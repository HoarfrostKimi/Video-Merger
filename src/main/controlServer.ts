// controlServer.ts - 局域网手机控制面板服务器
// 提供 REST API + 移动端网页，手机在同一 WiFi 下通过浏览器控制 App

import { createServer, Server, IncomingMessage, ServerResponse } from 'http'
import { networkInterfaces, freemem } from 'os'
import { join, basename } from 'path'
import { createReadStream, existsSync, readFileSync, statSync } from 'fs'
import { randomBytes } from 'crypto'
import { mergeVideos, getVideoInfo } from './ffmpeg'
import * as mergedFiles from './mergedFiles'
import { invalidateCache, type MergedSession, parseSessionFromFilePaths, upsertMergedSessions } from './mergedFiles'
import { mergeScanGroups, isFullMergeComplete } from './scanUtils'
import { genSessionBaseName } from '../shared/naming'
import { getInputFolders } from '../shared/inputFolders'
import { getMobileHtml } from './mobilePanelHtml'
export { getMobileHtml } from './mobilePanelHtml'
import { parseRange } from './httpUtils'
import { sanitizeConfigPatch } from './configUtils'
import { isPathUnderBases } from './pathUtils'
import {
  SessionStore, verifyPassword, isPasswordHash,
  parseCookies, buildSessionCookie, buildClearSessionCookie,
  PASSWORD_MASK, SESSION_COOKIE_NAME
} from './authUtils'
import { Readable, pipeline } from 'node:stream'
import {
  getRecordingConsoleOrigin,
  requestRecordingApi,
  subscribeRecordingUpdates,
  type RecordingApiResult,
} from './recordingService'

// ============ 类型定义 ============

interface VideoGroup {
  key: string
  folderName: string
  folderPath: string
  fileCount: number
  totalSize: number
  files: Array<{ name: string; path: string; size: number; modifiedAt: string }>
  date: string
  title: string
  lastTimestamp: number
  /** 该场直播开始时间戳（用于时间排序） */
  startTimestamp: number
}

interface AppConfig {
  inputFolder?: string
  inputFolder2?: string
  inputFolders?: string[]
  outputFolder?: string
  maxIntervalHours?: number
  concurrency?: number
  autoCloseApp?: boolean
  controlPassword?: string
  hiddenFolderKeys?: string[]
  /** 已合并的直播场次清单（精确匹配用，方案 A） */
  mergedSessions?: MergedSession[]
}

// 手机端分段回放用的 mpegts.js 源码（FLV/TS 解码）。
// 不能用 `?raw` 导入：electron-vite 会把 node_modules 的 ?raw 依赖 externalize 成运行时的
// require('mpegts.js/dist/mpegts.js?raw')，主进程启动即抛 Cannot find module 崩溃。
// 改为运行时按实际安装位置读文件：开发/vitest 在项目根 node_modules，安装版在 resources/app.asar 内（Electron 已补丁 fs）。
let mpegtsLibCache: string | null = null
function loadMpegtsLibSource(): string {
  if (mpegtsLibCache !== null) return mpegtsLibCache
  const rel = join('node_modules', 'mpegts.js', 'dist', 'mpegts.js')
  const roots: string[] = []
  if (process.resourcesPath) roots.push(join(process.resourcesPath, 'app.asar'))
  roots.push(process.cwd())
  try {
    if (__dirname) roots.push(join(__dirname, '..', '..'))
  } catch {
    /* 个别 ESM 运行环境没有 __dirname，忽略该候选路径 */
  }
  for (const root of roots) {
    try {
      const p = join(root, rel)
      if (existsSync(p)) {
        mpegtsLibCache = readFileSync(p, 'utf-8')
        return mpegtsLibCache
      }
    } catch {
      /* 当前候选路径不可读时继续尝试下一个 */
    }
  }
  console.error('[ControlServer] 未找到 node_modules/mpegts.js/dist/mpegts.js，手机端 FLV/TS 分段回放将不可用')
  mpegtsLibCache = ''
  return ''
}

// ============ 状态管理 ============

let controlServer: Server | null = null
let controlPort = 9820
let appStatus: 'idle' | 'scanning' | 'merging' | 'uploading' = 'idle'
let appStatusSince = Date.now() // 记录状态开始时间，用于超时判断
let mergePercent = 0
let currentMergeTask = ''
let mergeTotalTasks = 0
let mergeCurrentIndex = 0
/** 批量合并：已完成（成功+失败）的分组数 */
let mergeDoneTasks = 0
/** 批量合并：当前正在跑的并发路数 */
let mergeActiveTasks = 0
/** 批量合并：本次实际使用的并发上限 */
let mergeConcurrencyUsed = 1
let lastGroups: VideoGroup[] = []
let configRef: AppConfig = {}
let saveConfigFn: ((config: AppConfig) => void | boolean) | null = null
let loadConfigFn: (() => AppConfig) | null = null
/** 强制失效主 App 配置缓存（确保手机端读取到磁盘最新配置） */
let invalidateConfigCacheFn: (() => void) | null = null
/** CDP 投稿回调（由主进程注册，统一投稿引擎） */
let cdpUploadFn: ((filePaths: string[]) => Promise<{ ok?: boolean; error?: string }>) | null = null
// 主 App 的扫描函数回调（保证手机列表与 App 一致）
let scanFromMainApp: ((folderPath: string, maxIntervalHours: number) => Promise<VideoGroup[]>) | null = null
// 获取投稿完成状态的回调（由主 App 设置，CDP 投稿完成后返回 true）
let getUploadDoneFn: (() => boolean) | null = null
// 重置投稿完成状态的回调（新一轮投稿开始时调用）
let resetUploadDoneFn: (() => void) | null = null
/** 标记投稿完成（CDP 方案跑完后置主进程 uploadDone） */
let markUploadDoneFn: (() => void) | null = null
// 检查主 App 是否正在合并（防止手机端与桌面端同时合并）
let isMainAppMergingFn: (() => boolean) | null = null
// 合并互斥锁回调（由主 App 设置，统一控制合并状态）
let getIsMergingFn: (() => boolean) | null = null
let setIsMergingFn: ((value: boolean) => void) | null = null
// 登录限频：记录每个 IP 的失败次数和时间
const loginAttempts = new Map<string, { count: number; lastTime: number }>()
// 会话令牌存储：随机 token 与密码本身完全分离（HttpOnly Cookie / X-Token 均可携带）
const sessionStore = new SessionStore()

// 媒体短时播放票据：部分手机浏览器/内置 WebView 的原生 <video> 请求不带 Cookie 也不带 X-Token，
// 导致已合并 MP4 预览与整场 MP4 回放 401。由已登录页面用 X-Token 调 /api/media-ticket 换取
// 与资源绑定、10 分钟过期的随机票据（不等于会话令牌，也不能用于 /api/* 其它接口），
// 媒体 URL 仅附带 ?mt=<ticket>；服务端验票通过即放行对应媒体资源。
const MEDIA_TICKET_TTL_MS = 10 * 60 * 1000
const MEDIA_TICKET_MAX = 500
const mediaTickets = new Map<string, { resource: string; expiresAt: number }>()
let lastMediaTicketPrune = 0

function pruneMediaTickets(now: number): void {
  if (now - lastMediaTicketPrune < 60000 && mediaTickets.size < MEDIA_TICKET_MAX) return
  lastMediaTicketPrune = now
  for (const [ticket, info] of mediaTickets) {
    if (info.expiresAt <= now) mediaTickets.delete(ticket)
  }
  // 超上限时按插入顺序淘汰最早的票据，防止无限增长
  while (mediaTickets.size >= MEDIA_TICKET_MAX) {
    const first = mediaTickets.keys().next()
    if (first.done) break
    mediaTickets.delete(first.value)
  }
}

function issueMediaTicket(resource: string): string {
  const now = Date.now()
  pruneMediaTickets(now)
  const ticket = randomBytes(24).toString('hex')
  mediaTickets.set(ticket, { resource, expiresAt: now + MEDIA_TICKET_TTL_MS })
  return ticket
}

function mediaTicketValid(ticket: string, resource: string): boolean {
  if (!ticket || !resource) return false
  const info = mediaTickets.get(ticket)
  if (!info) return false
  if (info.expiresAt <= Date.now()) {
    mediaTickets.delete(ticket)
    return false
  }
  return info.resource === resource
}

/** 校验收到的媒体资源标识白名单（只允许两类媒体路径，禁止把票据当通用接口凭证） */
function normalizeMediaTicketResource(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (s.length === 0 || s.length > 2048) return null
  if (s.startsWith('/api/video-stream?name=')) return s
  if (s.startsWith('/api/recorder/media/') && !/[\\\s]/.test(s) && !s.includes('..')) return s
  return null
}

/** 密码变更时调用，吊销全部已有会话 */
export function clearControlSessions(): void {
  sessionStore.clear()
  mediaTickets.clear()
}

function getCurrentControlPassword(): string {
  const cfg = loadConfigFn ? loadConfigFn() : configRef
  return cfg.controlPassword || ''
}

function getRequestSessionToken(req: IncomingMessage): string {
  const headerToken = req.headers['x-token']
  if (typeof headerToken === 'string' && headerToken) return headerToken
  const cookies = parseCookies(req.headers.cookie)
  return cookies[SESSION_COOKIE_NAME] || ''
}
// 扫描互斥标志
let isScanning = false

// 投稿中的文件名列表（展示用手机端）
let uploadFileNames: string[] = []

// 合并文件列表缓存（避免每秒轮询都扫描目录）
let cachedMergedFiles: mergedFiles.MergedFile[] = []
let cachedMergedFilesTime = 0
const MERGED_FILES_CACHE_TTL = 5000 // 5秒缓存

// 移动端 HTML 缓存（避免每次请求都拼接 70KB 字符串）

// 视频文件信息缓存（避免每次 Range 请求都 statSync）
const videoFileCache = new Map<string, { path: string; size: number; cachedAt: number }>()

/** 清空视频文件信息缓存与合并列表缓存。
 *  桌面端删除文件 / 自动清理后必须调用，否则手机端预览会拿着已删除文件的旧路径/旧大小继续服务。 */
export function clearVideoFileCache(): void {
  videoFileCache.clear()
  cachedMergedFiles = []
  cachedMergedFilesTime = 0
}

// ============ 工具函数 ============

/** 获取本机局域网 IPv4 地址 */
export function getLocalIP(): string {
  const nets = networkInterfaces()
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address
      }
    }
  }
  return '127.0.0.1'
}

/** 设置配置回调 */
export function setConfigCallbacks(
  loadConfig: () => AppConfig,
  saveConfig: (config: AppConfig) => void | boolean,
  invalidateConfigCache?: () => void
): void {
  loadConfigFn = loadConfig
  saveConfigFn = saveConfig
  invalidateConfigCacheFn = invalidateConfigCache || null
  configRef = loadConfig()
}

/** 强制从磁盘读取最新配置（先失效主 App 配置缓存再读，避免读到陈旧值） */
function refreshConfigFromDisk(): AppConfig {
  if (invalidateConfigCacheFn) invalidateConfigCacheFn()
  if (loadConfigFn) configRef = loadConfigFn()
  return configRef
}

/** 刷新配置缓存（配置文件变更时调用） */
export function refreshConfig(): void {
  if (loadConfigFn) {
    configRef = loadConfigFn()
  }
}

/** 记录一次成功合并的直播场次（方案 A：精确到某一天某主播的某一场） */
function recordMergedSessionFromGroup(group: VideoGroup): void {
  const session = parseSessionFromFilePaths(group.files.map((f) => f.path))
  if (!session) return
  if (loadConfigFn) configRef = loadConfigFn()
  const sessions = upsertMergedSessions(configRef.mergedSessions || [], session)
  if (saveConfigFn) {
    const next = { ...configRef, mergedSessions: sessions }
    saveConfigFn(next)
    configRef = next
  }
  console.log(
    `[ControlServer] 记录已合并场次: ${session.date} ${session.title} ` +
      `${new Date(session.startTs).toLocaleTimeString()} - ${new Date(session.endTs).toLocaleTimeString()}`
  )
}

/** 设置 CDP 投稿回调（由主进程注册，手机端投稿统一走此回调） */
export function setCdpUploadCallback(
  fn: (filePaths: string[]) => Promise<{ ok?: boolean; error?: string }>
): void {
  cdpUploadFn = fn
}

/** 设置主 App 扫描回调（保证手机列表与 App 完全一致） */
export function setScanCallback(
  fn: (folderPath: string, maxIntervalHours: number) => Promise<VideoGroup[]>
): void {
  scanFromMainApp = fn
}

/** 设置投稿完成状态查询回调 */
export function setUploadDoneCallback(fn: () => boolean): void {
  getUploadDoneFn = fn
}

/** 设置投稿完成状态重置回调 */
export function setResetUploadDoneCallback(fn: () => void): void {
  resetUploadDoneFn = fn
}

/** 设置「标记投稿完成」回调（CDP 方案同步跑完后由本模块调用，置主进程完成信号） */
export function setMarkUploadDoneCallback(fn: () => void): void {
  markUploadDoneFn = fn
}

/** 设置主 App 合并状态检查回调 */
export function setIsMainAppMergingCallback(fn: () => boolean): void {
  isMainAppMergingFn = fn
}

/** 设置合并互斥锁回调 */
export function setMergeLockCallbacks(
  get: () => boolean,
  set: (value: boolean) => void
): void {
  getIsMergingFn = get
  setIsMergingFn = set
}

/** 主 App 扫描完成后同步结果到控制面板 */
export function updateScanResults(groups: VideoGroup[]): void {
  lastGroups = groups
}

/** 判断分组是否在排除列表（兼容旧 key 格式「日期_标题」，等于排除当天该主播全部场次） */
function existsOnDisk(dir: string, name: string): boolean {
  try {
    return statSync(join(dir, name)).isFile()
  } catch {
    return false
  }
}

function isGroupHidden(g: { key: string; date: string; title: string }, hiddenKeys: Set<string>): boolean {
  return hiddenKeys.has(g.key) || hiddenKeys.has(`${g.date}_${g.title}`)
}

/** 根据当前排除列表过滤 lastGroups（桌面端排除分组后调用） */
export function applyExcludeFilter(): void {
  if (loadConfigFn) configRef = loadConfigFn()
  const hiddenKeys = new Set(configRef.hiddenFolderKeys || [])
  lastGroups = lastGroups.filter((g) => !isGroupHidden(g, hiddenKeys))
}

/** 获取过滤后的分组列表 */
function getFilteredGroups(): VideoGroup[] {
  const hiddenKeys = new Set(configRef.hiddenFolderKeys || [])
  return lastGroups.filter((g) => !isGroupHidden(g, hiddenKeys))
}

/** 获取控制服务器地址 */
export function getControlUrl(): string {
  if (!controlServer) return ''
  const ip = getLocalIP()
  return `http://${ip}:${controlPort}`
}

/** 获取控制服务器端口 */
export function getControlPort(): number {
  return controlPort
}

// ============ 扫描逻辑（共享主 App 的扫描结果） ============

// 扫描由主 App 执行（通过 setScanCallback 设置的回调），保证列表完全一致

/** 执行扫描：优先使用主 App 回调，否则返回缓存结果 */
async function doScan(folderPath: string, maxIntervalHours: number): Promise<VideoGroup[]> {
  if (scanFromMainApp) {
    return await scanFromMainApp(folderPath, maxIntervalHours)
  }
  // 如果主 App 未设置回调，返回上次缓存的结果
  return lastGroups
}

// ============ HTTP 请求处理 ============

function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const body = JSON.stringify(data)
  // 手机面板页面由本服务同源提供，不下发任何 Access-Control-Allow-* 头，拒绝跨源网页调用
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  })
  res.end(body)
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let receivedBytes = 0
    let settled = false
    const MAX_SIZE = 10 * 1024 * 1024 // 按真实字节数限制 10MB（UTF-8 中文不能绕过）
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      receivedBytes += buf.length
      if (receivedBytes > MAX_SIZE) {
        settled = true
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      // 全部收齐后一次性解码，避免多字节字符跨 chunk 被拆出 U+FFFD
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', () => {
      if (settled) return
      settled = true
      reject(new Error('读取请求体失败'))
    })
  })
}

/**
 * 发起投稿：重置完成状态 → 由主进程后台跑 CDP 投稿。
 *
 * 由 /api/upload 与「合并投稿」（/api/merge/batch 带 autoUpload）共用。
 * 关键点：这一步跑在主进程里，不依赖手机端那条 HTTP 连接是否还活着。
 * 投稿可能要跑几分钟，不能把手机端这条 HTTP 连接挂住（手机锁屏/切后台会被系统掐断）；
 * 成败通过 appStatus + checkDone 轮询获取。
 */
async function startUploadByPaths(filePaths: string[]): Promise<{ ok: boolean; error?: string }> {
  if (resetUploadDoneFn) resetUploadDoneFn()
  appStatus = 'uploading'; appStatusSince = Date.now()
  uploadFileNames = filePaths.map((f) => basename(f))

  if (!cdpUploadFn) {
    appStatus = 'idle'; appStatusSince = Date.now()
    uploadFileNames = []
    return { ok: false, error: '投稿服务未就绪' }
  }

  // 后台跑，不 await
  void (async () => {
    try {
      const res = await cdpUploadFn(filePaths)
      if (res.ok) {
        console.log('[ControlServer] CDP 投稿完成')
        if (markUploadDoneFn) markUploadDoneFn()
      } else {
        console.error('[ControlServer] CDP 投稿未全部成功:', res.error)
        appStatus = 'idle'; appStatusSince = Date.now()
        uploadFileNames = []
      }
    } catch (e: unknown) {
      console.error('[ControlServer] CDP 投稿异常:', e)
      appStatus = 'idle'; appStatusSince = Date.now()
      uploadFileNames = []
    }
  })()
  return { ok: true }
}

// ============ 手机端录播控制代理（/api/recorder/*） ============
// 手机面板只和本服务同源通信（X-Token / HttpOnly Cookie），由主进程转发到只监听回环的录播控制台：
// - JSON 接口走 requestRecordingApi（沿用 1.2s 短缓存；写操作清缓存并推送 SSE 事件），
//   响应里以 /media/ 开头的 URL 统一改写成 /api/recorder/media/...（手机端同源拉流）
// - 媒体（片段 / MP4 / HLS / raw）与封面走流式代理并透传 Range，手机可直接拖动进度条

const RECORDER_ID_RE = /^[A-Za-z0-9_-]+$/
/** 媒体代理透传给手机端的上游响应头白名单（其它头一律不透传） */
const RECORDER_MEDIA_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']
/** 手机端录播 SSE 心跳间隔 */
const RECORDER_SSE_PING_MS = 20000

/**
 * 把录播控制台返回里所有以 /media/ 开头的字符串 URL 改写成经本服务代理的 /api/recorder/media/...，
 * 递归处理对象与数组；非 /media/ 开头的字符串保持原样。
 */
export function rewriteRecorderMediaUrls(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.startsWith('/media/') ? `/api/recorder${value}` : value
  }
  if (Array.isArray(value)) return value.map((item) => rewriteRecorderMediaUrls(item))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = rewriteRecorderMediaUrls(v)
    }
    return out
  }
  return value
}

/** 把 requestRecordingApi 的结果写回手机端：成功时改写媒体 URL，失败时保留上游 error 文案 */
function sendRecorderResult(res: ServerResponse, result: RecordingApiResult): void {
  if (result.ok) {
    sendJson(res, result.status, rewriteRecorderMediaUrls(result.data ?? {}))
    return
  }
  const data = result.data
  if (data && typeof data === 'object' && !Array.isArray(data) && typeof (data as Record<string, unknown>).error === 'string') {
    sendJson(res, result.status, rewriteRecorderMediaUrls(data))
    return
  }
  sendJson(res, result.status, { error: result.error || '录播服务请求失败' })
}

async function readRecorderJsonBody(req: IncomingMessage): Promise<{ ok: true; body: unknown } | { ok: false; error: string }> {
  let raw: string
  try {
    raw = await readBody(req)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : '读取请求体失败' }
  }
  if (!raw.trim()) return { ok: true, body: {} }
  try {
    return { ok: true, body: JSON.parse(raw) }
  } catch {
    return { ok: false, error: '请求格式错误' }
  }
}

/** 校验 /api/recorder/media/... 并转成控制台路径 /media/...；越权 / 反斜杠 / 空段 / 编码穿越一律返回 null */
function normalizeRecorderMediaPath(pathname: string): string | null {
  if (!pathname.startsWith('/api/recorder/media/')) return null
  const consolePath = pathname.slice('/api/recorder'.length)
  if (!consolePath.startsWith('/media/') || consolePath.length <= '/media/'.length) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(consolePath)
  } catch {
    return null
  }
  // 解码后再查一次，拦截 %2e%2e / %5c 这类编码绕过
  // eslint-disable-next-line no-control-regex -- 拒绝控制字符
  if (decoded.includes('..') || /[\\\u0000-\u001f]/.test(decoded) || decoded.includes('//')) return null
  if (consolePath.split('/').slice(1).some((seg) => !seg)) return null
  return consolePath
}

/** SSE：把录播状态变更事件推给手机面板（订阅 subscribeRecordingUpdates，20s 心跳；连接关闭即清理） */
function handleRecorderEvents(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  let closed = false
  let pingTimer: NodeJS.Timeout | null = null
  let unsubscribe: (() => void) | null = null
  const cleanup = (): void => {
    if (closed) return
    closed = true
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
    if (unsubscribe) { unsubscribe(); unsubscribe = null }
  }
  unsubscribe = subscribeRecordingUpdates((event) => {
    if (closed || res.writableEnded || res.destroyed) return
    try {
      res.write(`data: ${JSON.stringify(event)}\n\n`)
    } catch {
      cleanup()
    }
  })
  pingTimer = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) return
    try {
      res.write(': ping\n\n')
    } catch {
      cleanup()
    }
  }, RECORDER_SSE_PING_MS)
  if (typeof pingTimer.unref === 'function') pingTimer.unref()
  req.on('close', cleanup)
  res.on('close', cleanup)
  res.on('error', cleanup)
}

/** 拼出控制台上游地址；解析失败或跨源（防 //evil 等）返回 null */
function buildRecorderUpstreamUrl(origin: string, consolePath: string, search: string): string | null {
  try {
    const base = new URL(origin)
    const target = new URL(`${consolePath}${search}`, base)
    return target.origin === base.origin ? target.toString() : null
  } catch {
    return null
  }
}

/** 原样流式代理控制台二进制响应（媒体 / 封面）：透传 Range、状态码与白名单响应头，不缓存整包 */
async function proxyRecorderRaw(req: IncomingMessage, res: ServerResponse, consolePath: string, search: string): Promise<void> {
  const origin = getRecordingConsoleOrigin()
  if (!origin) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Recorder console not ready')
    return
  }
  const targetUrl = buildRecorderUpstreamUrl(origin, consolePath, search)
  if (!targetUrl) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Bad path')
    return
  }

  // 只透传 Range；要求上游不压缩（避免 Content-Length 与解压后的响应体错配）
  const upstreamHeaders: Record<string, string> = { 'accept-encoding': 'identity' }
  const range = req.headers.range
  if (typeof range === 'string' && range) upstreamHeaders.range = range

  const ctrl = new AbortController()
  const abortUpstream = (): void => { ctrl.abort() }
  res.on('close', abortUpstream)
  const method = req.method === 'HEAD' ? 'HEAD' : 'GET'
  let upstream: Response
  try {
    upstream = await fetch(targetUrl, { method, headers: upstreamHeaders, signal: ctrl.signal, redirect: 'manual' })
  } catch {
    res.off('close', abortUpstream)
    if (!res.destroyed && !res.writableEnded) {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('录播服务不可达')
    }
    return
  }
  if (res.destroyed || res.writableEnded) {
    ctrl.abort()
    try { await upstream.body?.cancel() } catch { /* 手机端已断开 */ }
    return
  }
  const outHeaders: Record<string, string> = {}
  for (const name of RECORDER_MEDIA_HEADERS) {
    const value = upstream.headers.get(name)
    if (value !== null) outHeaders[name] = value
  }
  res.writeHead(upstream.status, outHeaders)
  if (method === 'HEAD' || !upstream.body) {
    res.off('close', abortUpstream)
    res.end()
    return
  }
  const body = Readable.fromWeb(upstream.body as unknown as Parameters<typeof Readable.fromWeb>[0])
  pipeline(body, res, () => {
    res.off('close', abortUpstream)
    ctrl.abort()
  })
}

/** 手机端录播控制代理入口：/api/recorder/* 按与 /api/video-stream 相同的会话语义自行鉴权后转发 */
async function handleRecorderProxy(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  method: string
): Promise<void> {
  const pwd = getCurrentControlPassword()
  const isMediaReq = path.startsWith('/api/recorder/media/')
  const ticketOk = isMediaReq && mediaTicketValid(String(url.searchParams.get('mt') || ''), path)
  if (pwd && !sessionStore.validate(getRequestSessionToken(req)) && !ticketOk) {
    if (isMediaReq || /\/(segments|play)$/.test(path)) {
      console.warn(`[RecorderProxy] 401 ${method} ${path} cookie=${req.headers.cookie ? 'y' : 'n'} x-token=${req.headers['x-token'] ? 'y' : 'n'} mt=${url.searchParams.get('mt') ? 'y' : 'n'}`)
    }
    // 媒体流给 text 401（同 /api/video-stream），JSON 接口给 JSON 401（同其它 /api/*）
    if (path.startsWith('/api/recorder/media/')) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Unauthorized')
    } else {
      sendJson(res, 401, { error: '未授权，请先登录' })
    }
    return
  }
  if (path.startsWith('/api/recorder/media/')) {
    console.log(`[RecorderProxy] media ${method} ${path.slice('/api/recorder'.length)} range=${String(req.headers.range || '-')}`)
  }

  const rest = path.slice('/api/recorder'.length)
  const search = url.search

  // ---- SSE：录播状态变更推送 ----
  if (method === 'GET' && rest === '/events') {
    handleRecorderEvents(req, res)
    return
  }

  // ---- 媒体流（/api/recorder/media/* → console /media/*）----
  if (rest.startsWith('/media/')) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: '不支持的请求方式' })
      return
    }
    const mediaPath = normalizeRecorderMediaPath(path)
    if (!mediaPath) {
      sendJson(res, 400, { error: '不合法的媒体路径' })
      return
    }
    await proxyRecorderRaw(req, res, mediaPath, search)
    return
  }

  // ---- 封面缩略图（二进制流式代理）----
  const thumbMatch = rest.match(/^\/videos\/([^/]+)\/thumb$/)
  if (thumbMatch && method === 'GET') {
    const id = thumbMatch[1]
    if (!RECORDER_ID_RE.test(id)) {
      sendJson(res, 400, { error: '场次 id 不合法' })
      return
    }
    await proxyRecorderRaw(req, res, `/api/videos/${id}/thumb`, search)
    return
  }

  // ---- JSON 代理 ----
  if (method === 'GET' && rest === '/overview') {
    sendRecorderResult(res, await requestRecordingApi({ method: 'GET', path: '/api/overview' }))
    return
  }
  if (method === 'GET' && rest === '/rooms') {
    sendRecorderResult(res, await requestRecordingApi({ method: 'GET', path: `/api/rooms${search}` }))
    return
  }
  if (method === 'POST' && rest === '/rooms/resolve') {
    const parsed = await readRecorderJsonBody(req)
    if (!parsed.ok) { sendJson(res, 400, { error: parsed.error }); return }
    sendRecorderResult(res, await requestRecordingApi({ method: 'POST', path: '/api/rooms/resolve', body: parsed.body }))
    return
  }
  if (method === 'POST' && rest === '/rooms') {
    const parsed = await readRecorderJsonBody(req)
    if (!parsed.ok) { sendJson(res, 400, { error: parsed.error }); return }
    sendRecorderResult(res, await requestRecordingApi({ method: 'POST', path: '/api/rooms', body: parsed.body }))
    return
  }
  const roomAction = rest.match(/^\/rooms\/([^/]+)\/(start|stop|cut|live|stream)$/)
  if (roomAction && method === 'POST') {
    const id = roomAction[1]
    if (!RECORDER_ID_RE.test(id)) {
      sendJson(res, 400, { error: '房间 id 不合法' })
      return
    }
    sendRecorderResult(res, await requestRecordingApi({ method: 'POST', path: `/api/rooms/${id}/${roomAction[2]}` }))
    return
  }
  const roomItem = rest.match(/^\/rooms\/([^/]+)$/)
  if (roomItem) {
    const id = roomItem[1]
    if (!RECORDER_ID_RE.test(id)) {
      sendJson(res, 400, { error: '房间 id 不合法' })
      return
    }
    if (method === 'PUT') {
      const parsed = await readRecorderJsonBody(req)
      if (!parsed.ok) { sendJson(res, 400, { error: parsed.error }); return }
      sendRecorderResult(res, await requestRecordingApi({ method: 'PUT', path: `/api/rooms/${id}`, body: parsed.body }))
      return
    }
    if (method === 'DELETE') {
      sendRecorderResult(res, await requestRecordingApi({ method: 'DELETE', path: `/api/rooms/${id}${search}` }))
      return
    }
    sendJson(res, 405, { error: '不支持的请求方式' })
    return
  }
  if (method === 'GET' && rest === '/videos') {
    sendRecorderResult(res, await requestRecordingApi({ method: 'GET', path: `/api/videos${search}` }))
    return
  }
  const videoAction = rest.match(/^\/videos\/([^/]+)\/(play|follow|remux|stop|segments|files)$/)
  if (videoAction) {
    const id = videoAction[1]
    const action = videoAction[2]
    if (!RECORDER_ID_RE.test(id)) {
      sendJson(res, 400, { error: '场次 id 不合法' })
      return
    }
    // 只读查询：整场转封装（play）、分段秒开清单（segments）、场次文件清单（files）
    if (method === 'GET' && (action === 'play' || action === 'segments' || action === 'files')) {
      const result = await requestRecordingApi({ method: 'GET', path: `/api/videos/${id}/${action}${search}` })
      if (action === 'segments' || action === 'play') {
        const dataObj = result.data && typeof result.data === 'object' ? (result.data as Record<string, unknown>) : null
        const segCount = dataObj && Array.isArray(dataObj.segments) ? dataObj.segments.length : -1
        console.log(
          `[RecorderProxy] ${action} id=${id} -> ${result.status}` +
            (action === 'segments' ? ` segments=${segCount}` : '') +
            (result.ok ? '' : ` error=${String(result.error || (dataObj && dataObj.error) || '')}`)
        )
      }
      sendRecorderResult(res, result)
      return
    }
    if (method === 'POST' && action !== 'play' && action !== 'segments' && action !== 'files') {
      sendRecorderResult(res, await requestRecordingApi({ method: 'POST', path: `/api/videos/${id}/${action}` }))
      return
    }
  }

  sendJson(res, 404, { error: 'Not found' })
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost')
  const path = url.pathname
  const method = req.method || 'GET'

  // 跨源预检：不下发 Access-Control-Allow-*，浏览器跨源调用会被预检拦截
  if (method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  // 手机端分段回放的 mpegts.js（与桌面端同一份构建产物，供 FLV/TS 分段在手机浏览器里解码）
  if (path === '/mobile-assets/mpegts.js' && method === 'GET') {
    const src = loadMpegtsLibSource()
    if (!src) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('mpegts.js not available')
      return
    }
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff'
    })
    res.end(src)
    return
  }

  // 首页：登录页或控制面板（禁止缓存，确保每次加载最新内容）
  if (path === '/' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache', 'X-Content-Type-Options': 'nosniff' })
    res.end(getMobileHtml())
    return
  }

  // 认证状态探测（不需要认证，不计入登录失败次数，只校验随机会话令牌，绝不回显或比对密码）：
  if (path === '/api/auth-status' && method === 'GET') {
    const pwd = getCurrentControlPassword()
    sendJson(res, 200, {
      needPassword: !!pwd,
      valid: !pwd || sessionStore.validate(getRequestSessionToken(req))
    })
    return
  }

  // 登录接口（不需要认证，带限频保护；返回随机 Session Token 并种 HttpOnly Cookie）
  if (path === '/api/login' && method === 'POST') {
    try {
      const clientIp = req.socket.remoteAddress || 'unknown'
      const now = Date.now()
      // 惰性清理过期限频记录，防止 Map 随不同 IP 无限增长
      for (const [ip, a] of loginAttempts) {
        if (now - a.lastTime >= 60000) loginAttempts.delete(ip)
      }
      const attempt = loginAttempts.get(clientIp)
      // 检查是否被锁定（60秒内失败5次）
      if (attempt && now - attempt.lastTime < 60000 && attempt.count >= 5) {
        sendJson(res, 429, { error: '登录尝试过于频繁，请稍后再试' })
        return
      }
      // 超过60秒自动重置
      if (attempt && now - attempt.lastTime >= 60000) {
        loginAttempts.delete(clientIp)
      }
      const body = JSON.parse(await readBody(req))
      if (loadConfigFn) configRef = loadConfigFn()
      const password = getCurrentControlPassword()
      if (!password) {
        loginAttempts.delete(clientIp)
        sendJson(res, 200, { success: true, token: '' }, { 'Set-Cookie': buildClearSessionCookie() })
        return
      }
      if (verifyPassword(body && body.password, password)) {
        loginAttempts.delete(clientIp) // 登录成功，清除计数
        // 旧版明文密码首次验证通过后立即迁移为 scrypt 哈希（saveConfig 内部统一哈希）
        if (!isPasswordHash(password) && saveConfigFn) {
          saveConfigFn({ controlPassword: body.password })
          if (loadConfigFn) configRef = loadConfigFn()
        }
        const token = sessionStore.create()
        sendJson(
          res,
          200,
          { success: true, token },
          { 'Set-Cookie': buildSessionCookie(token, sessionStore.maxAgeSeconds) }
        )
      } else {
        // 登录失败，增加计数
        const prev = loginAttempts.get(clientIp) || { count: 0, lastTime: now }
        loginAttempts.set(clientIp, { count: prev.count + 1, lastTime: now })
        sendJson(res, 401, { error: '密码错误' })
      }
    } catch {
      sendJson(res, 400, { error: '请求格式错误' })
    }
    return
  }

  // GET /api/video-stream?name=... — 视频预览（同源 <video> 自动携带 HttpOnly Cookie 或 X-Token，不用 URL 传 token）
  if (path === '/api/video-stream' && method === 'GET') {
    try {
      const pwd = getCurrentControlPassword()
      const reqName = String(url.searchParams.get('name') || url.searchParams.get('index') || '')
      const ticketOk = mediaTicketValid(
        String(url.searchParams.get('mt') || ''),
        '/api/video-stream?name=' + reqName
      )
      if (pwd && !sessionStore.validate(getRequestSessionToken(req)) && !ticketOk) {
        console.warn(`[VideoStream] 401 未授权 name=${reqName.slice(0, 80)} cookie=${req.headers.cookie ? 'y' : 'n'} x-token=${req.headers['x-token'] ? 'y' : 'n'} mt=${url.searchParams.get('mt') ? 'y' : 'n'}`)
        res.writeHead(401); res.end('Unauthorized'); return
      }
      const nameParam = reqName
      if (!nameParam) { res.writeHead(400); res.end('Missing name'); return }
      // 缓存文件路径和大小，避免每次 Range 请求都 statSync
      let cached = videoFileCache.get(nameParam)
      // 缓存 5 秒 TTL：同名文件被覆盖/替换后重新 stat，避免拿旧 size 计算 Content-Length/Range 错配
      if (!cached || Date.now() - cached.cachedAt > 5000) {
        const files = await mergedFiles.scanFolderAsync(configRef.outputFolder || '')
        const found = files.find((f) => f.name === nameParam) || files.find((f) => String(f.index) === nameParam)
        if (!found) {
          console.warn(`[VideoStream] 404 找不到文件 name=${nameParam.slice(0, 80)} dir=${String(configRef.outputFolder || '')}`)
          res.writeHead(404); res.end('Not found'); return
        }
        const fp = found.path
        try { cached = { path: fp, size: statSync(fp).size, cachedAt: Date.now() }; videoFileCache.set(nameParam, cached) }
        catch { res.writeHead(404); res.end('Not found'); return }
      }
      const { path: fp, size: fileSize } = cached
      // Range 解析：非法区间回 416，end 钳制到文件尾，支持 bytes=-N 后缀区间
      const parsed = parseRange(req.headers.range, fileSize)
      if (parsed === 'invalid') {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` })
        res.end('Range Not Satisfiable')
        return
      }
      let stream
      // highWaterMark=1MB 减少 syscall，提升局域网吞吐
      const streamOpts = { highWaterMark: 1024 * 1024 }
      if (parsed) {
        const { start: s, end: e } = parsed
        console.log(`[VideoStream] 206 name=${nameParam.slice(0, 60)} range=${s}-${e}/${fileSize}`)
        res.writeHead(206, {
          'Content-Range': `bytes ${s}-${e}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': e - s + 1,
          'Content-Type': 'video/mp4'
        })
        stream = createReadStream(fp, { ...streamOpts, start: s, end: e })
      } else {
        console.log(`[VideoStream] 200 name=${nameParam.slice(0, 60)} size=${fileSize}`)
        res.writeHead(200, {
          'Content-Length': fileSize,
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes'
        })
        stream = createReadStream(fp, streamOpts)
      }
      stream.on('error', (err) => {
        console.error('[ControlServer] 视频流读取失败:', err.message)
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
      // 只用 res 的 close（响应结束或客户端中断）释放句柄。
      // 不能用 req.on('close')：Node 16+ 里请求体一收完它就触发，会立刻 destroy 读流导致手机端播放直接断流。
      res.on('close', () => {
        if (!res.writableFinished) console.warn(`[VideoStream] 连接提前关闭 name=${nameParam.slice(0, 60)}`)
        if (stream) stream.destroy()
      })
      stream.pipe(res)
    } catch {
      if (!res.headersSent) { res.writeHead(500); res.end('Stream error') }
    }
    return
  }

  // 手机端录播控制代理（/api/recorder/*）：在通用 /api/* 鉴权之前自行按相同会话语义校验后转发
  if (path === '/api/recorder' || path.startsWith('/api/recorder/')) {
    await handleRecorderProxy(req, res, url, path, method)
    return
  }

  // API 认证检查：只认 SessionStore 中的随机会话令牌（X-Token 或 HttpOnly Cookie）
  if (path.startsWith('/api/')) {
    const password = getCurrentControlPassword()
    if (password && !sessionStore.validate(getRequestSessionToken(req))) {
      sendJson(res, 401, { error: '未授权，请先登录' })
      return
    }
  }

  // 媒体播放票据：已登录页面（X-Token）为 <video> / mpegts.js 换取短时、资源绑定的 ?mt= 票据
  if (path === '/api/media-ticket' && method === 'POST') {
    try {
      const raw = await readBody(req)
      let resource = ''
      try {
        const parsed = JSON.parse(raw) as { resource?: unknown }
        resource = normalizeMediaTicketResource(parsed && parsed.resource) || ''
      } catch { resource = '' }
      if (!resource) {
        sendJson(res, 400, { error: '不支持的媒体资源' })
        return
      }
      sendJson(res, 200, { ticket: issueMediaTicket(resource), ttlMs: MEDIA_TICKET_TTL_MS })
    } catch {
      sendJson(res, 400, { error: '请求格式错误' })
    }
    return
  }

  // 手机端诊断上报：把播放器/页面里的真实失败原因写进主进程运行日志（不含凭据）
  if (path === '/api/client-log' && method === 'POST') {
    try {
      const raw = await readBody(req)
      let message = raw
      try {
        const parsed = JSON.parse(raw) as { message?: unknown }
        if (parsed && typeof parsed.message === 'string') message = parsed.message
      } catch { /* 非 JSON 时按纯文本记录 */ }
      console.warn('[MobileClient] ' + String(message || '').slice(0, 800))
    } catch { /* 日志上报失败不影响客户端 */ }
    sendJson(res, 200, { ok: true })
    return
  }

  // GET /api/status - 增强版状态接口
  if (path === '/api/status' && method === 'GET') {
    const uploadDone = getUploadDoneFn ? getUploadDoneFn() : false
    // 如果投稿完成且当前状态是 uploading，自动切换到完成状态
    if (uploadDone && appStatus === 'uploading') {
      appStatus = 'idle'
    }
    // 上传状态超时保护：如果 10 分钟内未完成（浏览器关闭等），自动重置
    if (appStatus === 'uploading' && !uploadDone && Date.now() - appStatusSince > 10 * 60 * 1000) {
      console.log('[ControlServer] 上传状态超时，已自动重置')
      appStatus = 'idle'
    }
    // 使用缓存的合并文件数量（避免每秒扫描目录）
    const now = Date.now()
    if (now - cachedMergedFilesTime > MERGED_FILES_CACHE_TTL) {
      cachedMergedFiles = await mergedFiles.scanFolderAsync(configRef.outputFolder || '')
      cachedMergedFilesTime = now
    }
    sendJson(res, 200, {
      status: appStatus,
      mergePercent,
      currentMergeTask,
      mergeTotalTasks,
      mergeCurrentIndex,
      mergeDoneTasks,
      mergeActiveTasks,
      mergeConcurrency: mergeConcurrencyUsed,
      uploadDone,
      mergedFilesCount: cachedMergedFiles.length,
      uploadFileNames
    })
    return
  }

  // GET /api/merged-files - 获取待投稿文件列表（扫描输出文件夹）
  if (path === '/api/merged-files' && method === 'GET') {
    // 显式请求时刷新缓存
    cachedMergedFiles = await mergedFiles.scanFolderAsync(configRef.outputFolder || '')
    cachedMergedFilesTime = Date.now()
    sendJson(res, 200, {
      files: cachedMergedFiles
    })
    return
  }

  // POST /api/merged-files/remove 和 /api/merged-files/clear 已移除
  // 投稿列表现在是输出文件夹的实时扫描，不再维护内存列表

  // GET /api/groups
  if (path === '/api/groups' && method === 'GET') {
    // 应用排除列表过滤（确保手机端始终与桌面端同步，强制读取磁盘最新配置）
    refreshConfigFromDisk()
    sendJson(res, 200, { groups: getFilteredGroups() })
    return
  }

  // POST /api/scan
  if (path === '/api/scan' && method === 'POST') {
    if (isScanning) {
      sendJson(res, 409, { error: '正在扫描中，请稍候' })
      return
    }
    if (appStatus !== 'idle') {
      sendJson(res, 400, { error: '当前忙碌，请等待完成' })
      return
    }
    try {
      isScanning = true
      appStatus = 'scanning'; appStatusSince = Date.now()
      refreshConfigFromDisk()
      const inputFolders = getInputFolders(configRef)
      const maxInterval = configRef.maxIntervalHours || 2.5
      if (inputFolders.length === 0) {
        appStatus = 'idle'
        sendJson(res, 400, { error: '未设置输入目录' })
        return
      }
      const lists: Array<Awaited<ReturnType<typeof doScan>>> = []
      for (const dir of inputFolders) lists.push(await doScan(dir, maxInterval))
      lastGroups = mergeScanGroups(lists)
      // 应用排除列表（强制读取磁盘最新配置，避免缓存陈旧导致已排除分组重新显示）
      refreshConfigFromDisk()
      const scanHiddenKeys = new Set(configRef.hiddenFolderKeys || [])
      lastGroups = lastGroups.filter((g) => !isGroupHidden(g, scanHiddenKeys))
      appStatus = 'idle'; appStatusSince = Date.now()
      isScanning = false
      sendJson(res, 200, { groups: lastGroups })
    } catch (e: unknown) {
      appStatus = 'idle'; appStatusSince = Date.now()
      isScanning = false
      sendJson(res, 500, { error: String(e) })
    }
    return
  }

  // POST /api/merge
  if (path === '/api/merge' && method === 'POST') {
    if (appStatus !== 'idle' || (isMainAppMergingFn && isMainAppMergingFn()) || (getIsMergingFn && getIsMergingFn())) {
      sendJson(res, 409, { error: '桌面端正在合并中' })
      return
    }
    try {
      const body = JSON.parse(await readBody(req))
      const groupKey: string = body.groupKey
      const group = lastGroups.find((g) => g.key === groupKey)
      if (!group) {
        sendJson(res, 404, { error: '未找到该分组' })
        return
      }
      if (loadConfigFn) configRef = loadConfigFn()
      const outputFolder = configRef.outputFolder
      if (!outputFolder) {
        sendJson(res, 400, { error: '未设置输出目录' })
        return
      }

      appStatus = 'merging'; appStatusSince = Date.now()
      if (setIsMergingFn) setIsMergingFn(true)
      mergePercent = 0
      mergeTotalTasks = 1
      mergeCurrentIndex = 0
      currentMergeTask = group.folderName
      const outputName = genSessionBaseName(group) + '.mp4'
      const outputPath = join(outputFolder, outputName)

      const filePaths = group.files.map((f) => f.path)
      const outcome = await mergeVideos(filePaths, outputPath, (percent) => {
        mergePercent = percent
      }, `http-single-${Date.now()}`)
      mergePercent = 100

      // 只有没有跳过/剔除任何分段时才把整场记为已合并，避免漏段后剩余源文件被永久隐藏
      if (isFullMergeComplete(outcome, filePaths.length)) {
        recordMergedSessionFromGroup(group)
      } else {
        console.warn(`[ControlServer] 合并有 ${outcome.skippedFiles.length} 个分段未参与，不记整场已合并: ${group.folderName}`)
      }

      appStatus = 'idle'; appStatusSince = Date.now()
      if (setIsMergingFn) setIsMergingFn(false)
      currentMergeTask = ''
      mergeTotalTasks = 0
      mergeCurrentIndex = 0

      // 合并完成，刷新缓存
      invalidateCache()
      videoFileCache.clear()

      // 重新扫描（使用主 App 的扫描逻辑 + 多目录合并，保证列表一致）
      const inputFoldersAfterMerge = getInputFolders(configRef)
      const maxInterval = configRef.maxIntervalHours || 2.5
      if (inputFoldersAfterMerge.length > 0) {
        const lists = []
        for (const dir of inputFoldersAfterMerge) lists.push(await doScan(dir, maxInterval))
        lastGroups = mergeScanGroups(lists)
      }
      // 合并后重新应用排除列表
      if (loadConfigFn) configRef = loadConfigFn()
      const hiddenKeysAfterMerge = new Set(configRef.hiddenFolderKeys || [])
      lastGroups = lastGroups.filter((g) => !isGroupHidden(g, hiddenKeysAfterMerge))

      sendJson(res, 200, { success: true, outputPath, groups: lastGroups })
    } catch (e: unknown) {
      appStatus = 'idle'; appStatusSince = Date.now()
      if (setIsMergingFn) setIsMergingFn(false)
      currentMergeTask = ''
      mergePercent = 0
      mergeTotalTasks = 0
      mergeCurrentIndex = 0
      sendJson(res, 500, { error: String(e) })
    }
    return
  }

  // POST /api/upload
  if (path === '/api/upload' && method === 'POST') {
    if (appStatus !== 'idle') {
      sendJson(res, 400, { error: '当前忙碌，请等待完成' })
      return
    }
    try {
      const body = JSON.parse(await readBody(req))
      // 支持两种模式：filePaths（完整路径）或 fileNames（文件名，从共享模块映射）
      let filePaths: string[] = body.filePaths
      if ((!filePaths || filePaths.length === 0) && body.fileNames && body.fileNames.length > 0) {
        // 从共享模块映射文件名到完整路径
        filePaths = await mergedFiles.findByNames(configRef.outputFolder || '', body.fileNames as string[])
      }
      if (!filePaths || filePaths.length === 0) {
        sendJson(res, 400, { error: '未指定文件' })
        return
      }
      // 路径校验：投稿文件必须位于输出目录内（防越权读取任意磁盘文件）
      if (!configRef.outputFolder || !filePaths.every((p: string) => isPathUnderBases(p, [configRef.outputFolder]))) {
        sendJson(res, 400, { error: '文件路径不合法（必须位于输出目录内）' })
        return
      }

      const result = await startUploadByPaths(filePaths)
      if (!result.ok) {
        sendJson(res, 500, { error: result.error || '投稿失败' })
        return
      }

      // 投稿状态保持为 uploading，等插件完成后再重置
      // 不立即设回 idle，让手机端能看到投稿进行中
      sendJson(res, 200, { success: true })
    } catch (e: unknown) {
      appStatus = 'idle'; appStatusSince = Date.now()
      uploadFileNames = []
      sendJson(res, 500, { error: String(e) })
    }
    return
  }

  // POST /api/upload/reset - 手动重置投稿状态
  if (path === '/api/upload/reset' && method === 'POST') {
    if (resetUploadDoneFn) resetUploadDoneFn()
    appStatus = 'idle'; appStatusSince = Date.now()
    uploadFileNames = []
    sendJson(res, 200, { success: true })
    return
  }

  // GET /api/config（控制密码脱敏：手机端设置页不使用该字段，只回传 *** 占位）
  if (path === '/api/config' && method === 'GET') {
    if (loadConfigFn) configRef = loadConfigFn()
    sendJson(res, 200, { ...configRef, controlPassword: configRef.controlPassword ? PASSWORD_MASK : '' })
    return
  }

  // POST /api/config（HTTP 严格 7 键正向白名单 + 类型校验 + 数值钳制；路径/密码/端口等均拒绝）
  if (path === '/api/config' && method === 'POST') {
    try {
      const body = JSON.parse(await readBody(req))
      if (saveConfigFn) {
        if (loadConfigFn) configRef = loadConfigFn()
        const patch = sanitizeConfigPatch(body, { http: true })
        const newConfig = { ...configRef, ...patch }
        const savedOk = saveConfigFn(newConfig)
        if (savedOk === false) {
          sendJson(res, 500, { error: '配置写入失败（配置损坏或磁盘写入异常），未保存' })
          return
        }
        configRef = newConfig
      }
      sendJson(res, 200, { success: true })
    } catch (e: unknown) {
      sendJson(res, 500, { error: String(e) })
    }
    return
  }

  // POST /api/merge/batch - 批量合并
  if (path === '/api/merge/batch' && method === 'POST') {
    if (appStatus !== 'idle' || (isMainAppMergingFn && isMainAppMergingFn()) || (getIsMergingFn && getIsMergingFn())) {
      sendJson(res, 409, { error: '桌面端正在合并中' })
      return
    }
    try {
      const body = JSON.parse(await readBody(req))
      const groupKeys: string[] = body.groupKeys || []
      if (groupKeys.length === 0) {
        sendJson(res, 400, { error: '未指定合并分组' })
        return
      }
      if (loadConfigFn) configRef = loadConfigFn()
      const outputFolder = configRef.outputFolder
      if (!outputFolder) {
        sendJson(res, 400, { error: '未设置输出目录' })
        return
      }

      appStatus = 'merging'; appStatusSince = Date.now()
      if (setIsMergingFn) setIsMergingFn(true)
      const results: string[] = []
      const failedGroups: Array<{ folderName: string; error: string }> = []
      const totalGroups = groupKeys.length
      mergeTotalTasks = totalGroups
      mergeCurrentIndex = 0
      mergeDoneTasks = 0
      mergeActiveTasks = 0

      // 只保留仍然存在的分组
      const tasks = groupKeys
        .map((key) => lastGroups.find((g) => g.key === key))
        .filter((g): g is VideoGroup => !!g)

      if (tasks.length === 0) {
        appStatus = 'idle'; appStatusSince = Date.now()
        if (setIsMergingFn) setIsMergingFn(false)
        mergeTotalTasks = 0
        sendJson(res, 400, { error: '选中的分组已不存在，请重新扫描' })
        return
      }

      // 与桌面端一致：并发上限 4，且不超过任务数
      const MAX_CONCURRENCY = 4
      const wanted = Math.max(1, configRef.concurrency || 3)
      const effectiveConcurrency = Math.min(wanted, MAX_CONCURRENCY, tasks.length)
      mergeConcurrencyUsed = effectiveConcurrency
      console.log(`[ControlServer] 批量合并 ${tasks.length} 个分组，并发数 ${effectiveConcurrency}（配置 ${wanted}）`)

      // 并行预探测每个分组首个文件时长（避免每个任务各自串行探测）
      const probeResults = await Promise.allSettled(
        tasks.map((t) => getVideoInfo(t.files[0].path).catch(() => ({ duration: 0, codec: '', width: 0, height: 0 })))
      )
      const estimatedDurations = probeResults.map((r) =>
        r.status === 'fulfilled' && r.value ? r.value.duration : 0
      )

      // 每个分组独立进度，整体进度 = 所有分组进度的平均值
      const percents = new Array<number>(tasks.length).fill(0)
      const updateOverallProgress = (): void => {
        const sum = percents.reduce((s, p) => s + p, 0)
        mergePercent = Math.min(99, Math.round(sum / tasks.length))
        mergeCurrentIndex = mergeDoneTasks
        currentMergeTask = `已完成 ${mergeDoneTasks}/${tasks.length} · 并行 ${mergeActiveTasks} 路`
      }

      let cursor = 0
      const FREE_MEM_THRESHOLD = 500 * 1024 * 1024 // 500MB
      /** 本批次已占用的输出文件名，防止并行任务同名覆盖 */
      const claimedNames = new Set<string>()

      const worker = async (): Promise<void> => {
        while (cursor < tasks.length) {
          const idx = cursor++
          const group = tasks[idx]
          mergeActiveTasks++
          updateOverallProgress()

          // 内存保护：可用内存不足时先等一等，仍不足则跳过该任务
          if (freemem() < FREE_MEM_THRESHOLD) {
            console.warn('[ControlServer] 可用内存不足，等待 3 秒后重试')
            await new Promise((r) => setTimeout(r, 3000))
            if (freemem() < FREE_MEM_THRESHOLD) {
              console.warn('[ControlServer] 内存仍然不足，跳过:', group.folderName)
              percents[idx] = 100
              failedGroups.push({ folderName: group.folderName, error: '内存不足，任务跳过' })
              mergeActiveTasks--
              mergeDoneTasks++
              updateOverallProgress()
              continue
            }
          }

          // 与桌面/定时任务统一新格式（parseMergedFileName 原生兼容新格式）；并行同名时加 -2/-3 防覆盖
          let outputName = genSessionBaseName(group) + '.mp4'
          if (claimedNames.has(outputName) || existsOnDisk(outputFolder, outputName)) {
            let n = 2
            let altName = `${genSessionBaseName({ ...group, title: `${group.title}-${n++}` })}.mp4`
            while (claimedNames.has(altName) || existsOnDisk(outputFolder, altName)) {
              altName = `${genSessionBaseName({ ...group, title: `${group.title}-${n++}` })}.mp4`
            }
            outputName = altName
          }
          claimedNames.add(outputName)
          const outputPath = join(outputFolder, outputName)

          try {
            const filePaths = group.files.map((f) => f.path)
            const outcome = await mergeVideos(filePaths, outputPath, (percent) => {
              percents[idx] = percent
              updateOverallProgress()
            }, `http-batch-${Date.now()}-${idx}`, estimatedDurations[idx])
            percents[idx] = 100
            results.push(outputPath)
            if (isFullMergeComplete(outcome, filePaths.length)) {
              recordMergedSessionFromGroup(group)
            } else {
              console.warn(`[ControlServer] 分组存在跳过分段，不记整场已合并: ${group.folderName}`)
            }
          } catch (e: unknown) {
            percents[idx] = 100
            const msg = e instanceof Error ? e.message : String(e)
            console.error(`[ControlServer] 合并失败: ${group.folderName} → ${msg}`)
            failedGroups.push({ folderName: group.folderName, error: msg })
          } finally {
            mergeActiveTasks--
            mergeDoneTasks++
            updateOverallProgress()
          }
        }
      }

      try {
        await Promise.all(Array.from({ length: effectiveConcurrency }, () => worker()))
      } finally {
        // 无论成功失败都要释放合并锁，避免手机端卡在「合并中」
        appStatus = 'idle'; appStatusSince = Date.now()
        if (setIsMergingFn) setIsMergingFn(false)
        currentMergeTask = ''
        mergeTotalTasks = 0
        mergeCurrentIndex = 0
        mergeDoneTasks = 0
        mergeActiveTasks = 0
        mergePercent = 0
      }

      if (failedGroups.length > 0) {
        console.warn(`[ControlServer] 批量合并有 ${failedGroups.length} 个分组失败`)
      }
      // 全部失败视为整体失败（保持原有错误语义）
      if (results.length === 0 && failedGroups.length > 0) {
        sendJson(res, 500, { error: failedGroups[0].error, failedGroups })
        return
      }

      // 合并完成，刷新缓存
      invalidateCache()
      videoFileCache.clear()

      // 重新扫描（所有输入目录都要扫，避免批量合并后其他目录的分组凭空消失）
      const inputFoldersAfterBatch = getInputFolders(configRef)
      const maxInterval = configRef.maxIntervalHours || 2.5
      if (inputFoldersAfterBatch.length > 0) {
        const lists = []
        for (const dir of inputFoldersAfterBatch) lists.push(await doScan(dir, maxInterval))
        lastGroups = mergeScanGroups(lists)
      }
      // 重新应用排除列表（手机端不提供排除入口，但仍需与桌面端保持一致）
      refreshConfigFromDisk()
      const hiddenKeysAfterMerge = new Set(configRef.hiddenFolderKeys || [])
      lastGroups = lastGroups.filter((g) => !isGroupHidden(g, hiddenKeysAfterMerge))

      // 合并投稿：由电脑端直接发起投稿，不依赖手机端那条长连接是否还活着。
      // （手机端等 8 个组的合并结果要挂好几十秒，锁屏/切后台很容易被系统掐断）
      let uploaded = false
      let uploadError: string | undefined
      if (body.autoUpload && results.length > 0) {
        const r = await startUploadByPaths(results)
        uploaded = r.ok
        uploadError = r.error
        if (r.ok) {
          console.log(`[ControlServer] 合并完成，已自动打开投稿页（${results.length} 个文件）`)
        } else {
          console.error('[ControlServer] 合并完成，但自动投稿失败:', r.error)
        }
      }

      sendJson(res, 200, { success: true, outputPaths: results, groups: lastGroups, uploaded, uploadError, failedGroups })
    } catch (e: unknown) {
      appStatus = 'idle'; appStatusSince = Date.now()
      if (setIsMergingFn) setIsMergingFn(false)
      currentMergeTask = ''
      mergePercent = 0
      mergeTotalTasks = 0
      mergeCurrentIndex = 0
      mergeDoneTasks = 0
      mergeActiveTasks = 0
      sendJson(res, 500, { error: String(e) })
    }
    return
  }

  // 404
  sendJson(res, 404, { error: 'Not found' })
}

// ============ 移动端 HTML 页面（含登录、分组管理、批量操作、设置） ============

// ============ 服务器启动/停止 ============

/** 启动控制服务器 */
export async function startControlServer(port: number = 9820): Promise<string> {
  // 如果端口变了，重启服务器
  if (controlServer && controlPort !== port) {
    console.log('[ControlServer] 端口变更 ' + controlPort + ' -> ' + port + '，正在重启...')
    stopControlServer()
  }
  if (controlServer) return getControlUrl()
  controlPort = port

  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      handleRequest(req, res).catch((e) => {
        console.error('[ControlServer] 请求处理错误:', e)
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'Internal error' })
        }
      })
    })

    server.listen(controlPort, '0.0.0.0', () => {
      const addr = server.address()
      if (addr && typeof addr === 'object') controlPort = addr.port
      controlServer = server
      const url = getControlUrl()
      console.log('[ControlServer] 已启动:', url)
      resolve(url)
    })

    server.on('error', (e) => {
      console.error('[ControlServer] 启动失败:', e)
      reject(e)
    })
  })
}

/** 停止控制服务器 */
export function stopControlServer(): void {
  if (controlServer) {
    controlServer.close()
    // Node 18+：立即断开 keep-alive 空闲连接，避免重启端口或退出时被残留连接挂住
    const s = controlServer as Server & { closeAllConnections?: () => void }
    if (typeof s.closeAllConnections === 'function') s.closeAllConnections()
    controlServer = null
    console.log('[ControlServer] 已停止')
  }
}
