// controlServer.ts - 局域网手机控制面板服务器
// 提供 REST API + 移动端网页，手机在同一 WiFi 下通过浏览器控制 App

import { createServer, Server, IncomingMessage, ServerResponse } from 'http'
import { networkInterfaces, freemem } from 'os'
import { join, basename } from 'path'
import { createReadStream, statSync } from 'fs'
import { mergeVideos, getVideoInfo } from './ffmpeg'
import * as mergedFiles from './mergedFiles'
import { invalidateCache, type MergedSession, parseSessionFromFilePaths, upsertMergedSessions } from './mergedFiles'
import { mergeScanGroups, isFullMergeComplete } from './scanUtils'
import { genSessionBaseName } from '../shared/naming'
import { CONFIG_LIMITS } from '../shared/configRules'
import { parseRange } from './httpUtils'
import { sanitizeConfigPatch } from './configUtils'
import { isPathUnderBases } from './pathUtils'
import {
  SessionStore, verifyPassword, isPasswordHash,
  parseCookies, buildSessionCookie, buildClearSessionCookie,
  PASSWORD_MASK, SESSION_COOKIE_NAME
} from './authUtils'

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
  outputFolder?: string
  maxIntervalHours?: number
  concurrency?: number
  pluginLinkage?: boolean
  autoCloseBrowser?: boolean
  autoCloseApp?: boolean
  controlPassword?: string
  hiddenFolderKeys?: string[]
  /** 已合并的直播场次清单（精确匹配用，方案 A） */
  mergedSessions?: MergedSession[]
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
let registerFileForServeFn: ((filePaths: string[]) => Promise<string[]>) | null = null
let openExternalFn: ((url: string) => void) | null = null
/** CDP 投稿回调（uploadEngine === 'cdp' 时由主进程注册） */
let cdpUploadFn: ((filePaths: string[], probeOnly?: boolean) => Promise<{ handled: boolean; ok?: boolean; error?: string }>) | null = null
// 主 App 的扫描函数回调（保证手机列表与 App 一致）
let scanFromMainApp: ((folderPath: string, maxIntervalHours: number) => Promise<VideoGroup[]>) | null = null
// 获取投稿完成状态的回调（由主 App 设置，插件投稿完成后返回 true）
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

/** 密码变更时调用，吊销全部已有会话 */
export function clearControlSessions(): void {
  sessionStore.clear()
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
let mobileHtmlCache = ''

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

/** 设置文件服务器批量注册回调（一批文件共享一个一次性完成令牌） */
export function setFileServerCallback(register: (filePaths: string[]) => Promise<string[]>): void {
  registerFileForServeFn = register
}

/** 设置打开外部链接回调 */
export function setOpenExternalCallback(fn: (url: string) => void): void {
  openExternalFn = fn
}

/**
 * 设置 CDP 投稿回调（由主进程注册）。
 * @param probeOnly 只问「当前是否 CDP 引擎」，不真正投稿（用于分流判断）
 * 返回 handled:false 表示当前配置不是 CDP 引擎，调用方回落到扩展流程。
 */
export function setCdpUploadCallback(
  fn: (filePaths: string[], probeOnly?: boolean) => Promise<{ handled: boolean; ok?: boolean; error?: string }>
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
 * 发起投稿：重置完成状态 → 注册文件到本地文件服务器 → 打开 B站投稿页。
 *
 * 由 /api/upload 与「合并投稿」（/api/merge/batch 带 autoUpload）共用。
 * 关键点：这一步跑在主进程里，不依赖手机端那条 HTTP 连接是否还活着。
 */
async function startUploadByPaths(filePaths: string[]): Promise<{ ok: boolean; error?: string }> {
  // 重置投稿完成状态（新一轮投稿开始）
  if (resetUploadDoneFn) resetUploadDoneFn()
  appStatus = 'uploading'; appStatusSince = Date.now()
  // 记录投稿文件名（展示用手机端）
  uploadFileNames = filePaths.map((f) => basename(f))

  // CDP 方案：主进程直接接管已登录浏览器完成投稿，不开浏览器、不注册文件服务。
  //
  // 与扩展方案一样「立即返回」：投稿可能要跑几分钟，不能把手机端这条 HTTP 连接挂住
  // （手机锁屏/切后台会被系统掐断）。成败通过 appStatus + checkDone 轮询获取。
  if (cdpUploadFn) {
    let r: { handled: boolean; ok?: boolean; error?: string }
    try {
      // 先同步问一次「是否 CDP 引擎」，避免对非 CDP 配置误起异步任务
      r = await cdpUploadFn([], true)
    } catch {
      r = { handled: false }
    }
    if (r.handled) {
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
    // handled:false → 当前不是 CDP 引擎，回落到下面的扩展流程
  }

  if (!registerFileForServeFn) {
    appStatus = 'idle'; appStatusSince = Date.now()
    uploadFileNames = []
    return { ok: false, error: '投稿服务未就绪' }
  }

  try {
    const fileUrls = await registerFileForServeFn(filePaths)

    // 打开B站投稿页
    let bilibiliUrl = 'https://member.bilibili.com/platform/upload/video/frame'
    bilibiliUrl += '?autoFiles=' + fileUrls.map((u) => encodeURIComponent(u)).join(',')
    if (!openExternalFn) {
      appStatus = 'idle'; appStatusSince = Date.now()
      uploadFileNames = []
      return { ok: false, error: '未注册打开浏览器回调，投稿页未打开' }
    }
    openExternalFn(bilibiliUrl)
    return { ok: true }
  } catch (e: unknown) {
    appStatus = 'idle'; appStatusSince = Date.now()
    uploadFileNames = []
    return { ok: false, error: '注册待投稿文件失败：' + String(e) }
  }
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
      if (pwd && !sessionStore.validate(getRequestSessionToken(req))) {
        res.writeHead(401); res.end('Unauthorized'); return
      }
      const nameParam = url.searchParams.get('name') || url.searchParams.get('index') || ''
      if (!nameParam) { res.writeHead(400); res.end('Missing name'); return }
      // 缓存文件路径和大小，避免每次 Range 请求都 statSync
      let cached = videoFileCache.get(nameParam)
      // 缓存 5 秒 TTL：同名文件被覆盖/替换后重新 stat，避免拿旧 size 计算 Content-Length/Range 错配
      if (!cached || Date.now() - cached.cachedAt > 5000) {
        const files = await mergedFiles.scanFolderAsync(configRef.outputFolder || '')
        const found = files.find((f: any) => f.name === nameParam) || files.find((f: any) => String(f.index) === nameParam)
        if (!found) { res.writeHead(404); res.end('Not found'); return }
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
        res.writeHead(206, {
          'Content-Range': `bytes ${s}-${e}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': e - s + 1,
          'Content-Type': 'video/mp4'
        })
        stream = createReadStream(fp, { ...streamOpts, start: s, end: e })
      } else {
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
      req.on('close', () => { if (stream) stream.destroy() })
      stream.pipe(res)
    } catch {
      if (!res.headersSent) { res.writeHead(500); res.end('Stream error') }
    }
    return
  
  }  // API 认证检查：只认 SessionStore 中的随机会话令牌（X-Token 或 HttpOnly Cookie）
  if (path.startsWith('/api/')) {
    const password = getCurrentControlPassword()
    if (password && !sessionStore.validate(getRequestSessionToken(req))) {
      sendJson(res, 401, { error: '未授权，请先登录' })
      return
    }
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
      const inputFolder = configRef.inputFolder
      const maxInterval = configRef.maxIntervalHours || 2.5
      if (!inputFolder) {
        appStatus = 'idle'
        sendJson(res, 400, { error: '未设置输入目录' })
        return
      }
      lastGroups = await doScan(inputFolder, maxInterval)
      // 如果配置了第二个目录，也扫描并合并（共享 helper，与桌面端一致）
      const folder2 = configRef.inputFolder2
      if (folder2 && folder2 !== inputFolder) {
        const groups2 = await doScan(folder2, maxInterval)
        lastGroups = mergeScanGroups([lastGroups, groups2])
      }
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

      // 重新扫描（使用主 App 的扫描逻辑 + 共享双目录合并，保证列表一致）
      const inputFolder = configRef.inputFolder
      const maxInterval = configRef.maxIntervalHours || 2.5
      if (inputFolder) {
        const lists = [await doScan(inputFolder, maxInterval)]
        const folder2 = configRef.inputFolder2
        if (folder2 && folder2 !== inputFolder) lists.push(await doScan(folder2, maxInterval))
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
            let altName = ''
            do {
              altName = `${genSessionBaseName({ ...group, title: `${group.title}-${n++}` })}.mp4`
            } while (claimedNames.has(altName) || existsOnDisk(outputFolder, altName))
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

      // 重新扫描（双目录都要扫：此前只扫 inputFolder，批量合并后第二目录的分组会凭空消失）
      const inputFolder = configRef.inputFolder
      const maxInterval = configRef.maxIntervalHours || 2.5
      if (inputFolder) {
        const lists = [await doScan(inputFolder, maxInterval)]
        const folder2 = configRef.inputFolder2
        if (folder2 && folder2 !== inputFolder) lists.push(await doScan(folder2, maxInterval))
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

export function getMobileHtml(): string {
  if (mobileHtmlCache) return mobileHtmlCache
  mobileHtmlCache = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>视频合并控制</title>
<style>
:root{--primary:#1677ff;--primary-light:#e6f4ff;--success:#52c41a;--success-light:#f6ffed;--warning:#faad14;--warning-light:#fffbe6;--danger:#ff4d4f;--danger-light:#fff1f0;--orange:#fa8c16;--text:#262626;--text-secondary:#8c8c8c;--bg:#f5f5f5;--bg-card:#fff;--border:#f0f0f0;--shadow:0 1px 4px rgba(0,0,0,.08);--shadow-lg:0 4px 16px rgba(0,0,0,.12);--radius:12px;--radius-sm:8px}
*{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:var(--bg);color:var(--text);padding:12px;padding-bottom:90px;-webkit-font-smoothing:antialiased}
/* 卡片 */
.card{background:var(--bg-card);border-radius:var(--radius);padding:16px;margin-bottom:12px;box-shadow:var(--shadow);transition:box-shadow .25s ease}
.card:active{box-shadow:var(--shadow-lg)}
.card h3{font-size:15px;font-weight:600;margin-bottom:12px;color:var(--primary)}
/* 状态栏 */
.status-bar{padding:20px 16px;text-align:center}
.status-text{font-size:20px;font-weight:700;margin-bottom:6px;letter-spacing:.3px}
.status-detail{font-size:13px;color:var(--text-secondary);margin-bottom:10px;word-break:break-all;line-height:1.5}
.progress-wrap{width:100%;height:14px;background:#e8e8e8;border-radius:7px;overflow:hidden;margin-top:10px}
.progress-fill{height:100%;background:linear-gradient(90deg,var(--primary),#69b1ff,#52c41a);border-radius:7px;background-size:200% 100%;animation:progressShine 2s ease infinite;transition:width .4s cubic-bezier(.4,0,.2,1)}
@keyframes progressShine{0%{background-position:200% 0}100%{background-position:-200% 0}}
.progress-text{font-size:22px;font-weight:700;color:var(--primary);margin-top:6px;letter-spacing:.5px}
/* 投稿状态 */
.upload-status{border-radius:var(--radius-sm);padding:14px;margin-top:10px}
.upload-status.uploading{background:var(--warning-light);border:1px solid #ffd591}
.upload-status.done{background:var(--success-light);border:1px solid #b7eb8f}
.upload-status .title{font-size:15px;font-weight:600;margin-bottom:6px}
.upload-status .files{font-size:12px;color:#666;margin-top:8px}
.upload-status .files div{padding:3px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* 分组列表 */
.group-item{display:flex;align-items:center;padding:12px 0;border-bottom:1px solid var(--border);transition:background .15s ease;border-radius:4px;margin:0 -4px;padding:12px 4px}
.group-item:active{background:#f5f5f5}
.group-item:last-child{border-bottom:none}
.group-check{margin-right:12px;width:22px;height:22px;flex-shrink:0;accent-color:var(--primary);cursor:pointer}
.group-info{flex:1;min-width:0}
.group-name{font-size:15px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.4}
.group-meta{font-size:12px;color:var(--text-secondary);margin-top:4px}
/* 日期筛选条 */
.date-filter{display:flex;gap:8px;overflow-x:auto;padding:0 0 10px;margin-bottom:4px;border-bottom:1px solid var(--border);-webkit-overflow-scrolling:touch;scrollbar-width:none}
.date-filter::-webkit-scrollbar{display:none}
.date-chip{flex-shrink:0;display:inline-flex;align-items:center;padding:7px 12px;border-radius:999px;background:#f0f0f0;color:#595959;font-size:12px;font-weight:500;white-space:nowrap;cursor:pointer;transition:all .2s ease;min-height:34px;line-height:1;-webkit-user-select:none;user-select:none}
.date-chip:active{transform:scale(.95)}
.date-chip.active{background:var(--primary);color:#fff;box-shadow:0 2px 6px rgba(22,119,255,.3)}
.date-chip .cnt{margin-left:5px;font-size:11px;opacity:.7}
.date-chip.active .cnt{opacity:.85}
.group-count{float:right;font-size:12px;color:var(--text-secondary);font-weight:400}
/* 按钮 */
.btn{display:inline-flex;align-items:center;justify-content:center;padding:10px 18px;border-radius:var(--radius-sm);border:none;font-size:14px;font-weight:500;cursor:pointer;transition:all .2s ease;min-height:44px;-webkit-user-select:none;user-select:none}
.btn:active{transform:scale(.96);opacity:.85}
.btn-primary{background:var(--primary);color:#fff}
.btn-primary:active{background:#0958d9}
.btn-success{background:var(--success);color:#fff}
.btn-success:active{background:#389e0d}
.btn-warning{background:var(--warning);color:#fff}
.btn-warning:active{background:#d48806}
.btn-danger{background:var(--danger);color:#fff}
.btn-danger:active{background:#cf1322}
.btn-ghost{background:#f0f0f0;color:var(--text)}
.btn-ghost:active{background:#d9d9d9}
.btn-block{display:flex;width:100%;text-align:center;padding:14px;font-size:15px}
.btn:disabled{opacity:.45;cursor:not-allowed;transform:none!important}
/* 底部栏 */
.bottom-bar{position:fixed;bottom:0;left:0;right:0;background:var(--bg-card);padding:10px 12px;padding-bottom:calc(10px + env(safe-area-inset-bottom,0));display:flex;gap:8px;box-shadow:0 -2px 8px rgba(0,0,0,.08);z-index:10;flex-wrap:wrap;border-top:1px solid var(--border)}
.bottom-bar .btn{flex:1;min-width:0;font-size:13px;padding:10px 8px;min-height:44px}
/* 空状态 */
.empty{text-align:center;padding:48px 20px;color:var(--text-secondary);font-size:14px;line-height:1.6}
/* 投稿列表展开/收起 */
.upload-expand{text-align:center;padding:14px 0;color:var(--primary);font-size:13px;font-weight:500;cursor:pointer;user-select:none;-webkit-tap-highlight-color:transparent}
.upload-expand:active{opacity:.7}
/* 视频预览浮层 */
.video-overlay{display:none;position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,.92);z-index:999;flex-direction:column;align-items:center;justify-content:center}
.video-overlay video{max-width:100%;max-height:80vh;border-radius:4px}
.video-close{position:absolute;top:16px;right:16px;width:40px;height:40px;background:rgba(255,255,255,.2);border:none;border-radius:50%;color:#fff;font-size:22px;cursor:pointer;display:flex;align-items:center;justify-content:center}
/* Toast */
.toast{position:fixed;top:20px;left:50%;transform:translateX(-50%) translateY(-20px);background:rgba(0,0,0,.8);color:#fff;padding:12px 24px;border-radius:var(--radius-sm);font-size:14px;z-index:100;opacity:0;transition:all .3s ease;pointer-events:none;white-space:nowrap;backdrop-filter:blur(8px)}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
/* Tab栏 */
.tab-bar{display:flex;gap:0;margin-bottom:12px;background:var(--bg-card);border-radius:var(--radius);overflow:hidden;box-shadow:var(--shadow);border:1px solid var(--border)}
.tab{flex:1;text-align:center;padding:12px 6px;font-size:13px;font-weight:500;cursor:pointer;color:var(--text-secondary);transition:all .25s ease;position:relative}
.tab:active{background:#f5f5f5}
.tab.active{color:var(--primary);background:var(--primary-light);font-weight:600}
/* 登录页 */
.login-box{max-width:340px;margin:80px auto;text-align:center}
.login-box .card{padding:32px 24px}
.login-box input{width:100%;padding:14px 16px;border:1.5px solid #d9d9d9;border-radius:var(--radius-sm);font-size:16px;margin:16px 0;transition:border-color .25s ease;outline:none}
.login-box input:focus{border-color:var(--primary);box-shadow:0 0 0 3px rgba(22,119,255,.15)}
.login-box .btn{width:100%;padding:14px;font-size:16px;min-height:48px}
.hidden{display:none!important}
.section-title{font-size:13px;color:var(--text-secondary);margin:16px 0 10px;padding-left:4px;font-weight:500}
.setting-row{display:flex;justify-content:space-between;align-items:center;padding:12px 0;border-bottom:1px solid #f5f5f5;min-height:48px}
.setting-row label{font-size:14px;flex:1;margin-right:12px;color:var(--text)}
.setting-row input,.setting-row select{padding:8px 12px;border:1.5px solid #d9d9d9;border-radius:6px;font-size:14px;width:120px;outline:none;transition:border-color .2s}
.setting-row input:focus,.setting-row select:focus{border-color:var(--primary)}
/* 状态颜色 */
.status-idle .status-text{color:var(--success)}
.status-scanning .status-text{color:var(--primary)}
.status-merging .status-text{color:var(--orange)}
.status-uploading .status-text{color:var(--warning)}
.status-done .status-text{color:var(--success)}
/* 动画 */
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
.pulse{animation:pulse 1.5s ease-in-out infinite}
/* 断线提示条 */
.disconnect-banner{background:var(--danger-light);border:1px solid #ffa39e;border-radius:var(--radius-sm);padding:12px 16px;margin-bottom:12px;text-align:center;color:#cf1322;font-size:14px;font-weight:600;display:none;line-height:1.5}
</style>
</head>
<body>
<div class="toast" id="toast"></div>
<div class="disconnect-banner" id="disconnectBanner">连接已断开，请检查网络</div>

<!-- 登录页 -->
<div id="loginPage" class="login-box">
  <div class="card">
    <h3 style="text-align:center;font-size:18px;margin-bottom:16px">视频合并控制</h3>
    <input type="password" id="passwordInput" placeholder="请输入控制密码" onkeypress="if(event.key==='Enter')doLogin()">
    <button class="btn btn-primary btn-block" onclick="doLogin()">登录</button>
  </div>
</div>

<!-- 主页面 -->
<div id="mainPage" class="hidden">
  <div class="tab-bar">
    <div class="tab active" onclick="switchTab('groups')">分组</div>
    <div class="tab" onclick="switchTab('upload')">投稿</div>
    <div class="tab" onclick="switchTab('settings')">设置</div>
  </div>

  <!-- 状态卡片 -->
  <div class="card status-bar" id="statusCard">
    <div class="status-text" id="statusText">空闲</div>
    <div class="status-detail" id="statusDetail">就绪</div>
    <div class="progress-wrap" id="progressBar" style="display:none">
      <div class="progress-fill" id="progressFill" style="width:0%"></div>
    </div>
    <div class="progress-text" id="progressText" style="display:none">0%</div>
    <!-- 投稿状态区域 -->
    <div id="uploadStatusArea"></div>
  </div>

  <!-- 已合并文件提示（已移除） -->

  <!-- 分组列表 -->
  <div id="tabGroups">
    <div class="card">
      <h3 style="display:flex;align-items:center;gap:8px">视频分组 <span class="group-count" id="groupCount" style="float:none;margin-left:auto"></span><span id="selectAllWrap" style="font-size:12px;color:#1890ff;cursor:pointer;flex-shrink:0" onclick="toggleSelectAll()">全选</span></h3>
      <div class="date-filter" id="dateFilter"></div>
      <div id="groupList"><div class="empty">点击下方「扫描」按钮加载</div></div>
    </div>
  </div>

  <!-- 投稿页 -->
  <div id="tabUpload" class="hidden">
    <div class="card">
      <h3>待投稿文件 <span id="uploadSelectAllWrap" style="float:right;font-size:12px;color:#1890ff;cursor:pointer" onclick="toggleUploadSelectAll()">全选</span></h3>
      <div id="uploadFileList"><div class="empty">暂无已合并文件，请先合并</div></div>
      <div style="margin-top:12px">
        <button class="btn btn-success btn-block" onclick="doUploadSelected()" id="uploadSelectedBtn" disabled>投稿选中文件</button>
      </div>
    </div>
  </div>

  <!-- 设置页 -->
  <div id="tabSettings" class="hidden">
    <div class="card">
      <h3>设置</h3>
      <div id="settingsContent"><div class="empty">加载中...</div></div>
    </div>
  </div>
</div>

<!-- 视频预览浮层 -->
<div class="video-overlay" id="videoPlayerOverlay" onclick="closeVideoPreview()">
  <button class="video-close" onclick="event.stopPropagation();closeVideoPreview()">✕</button>
  <video id="videoPlayer" controls autoplay onclick="event.stopPropagation()"></video>
</div>

<div class="bottom-bar" id="bottomBar">
  <button class="btn btn-primary" id="scanBtn" onclick="doScan()">📡 扫描</button>
  <button class="btn btn-success" id="batchMergeBtn" onclick="doBatchMerge()" disabled>⚡ 批量合并</button>
  <button class="btn btn-warning" id="mergeUploadBtn" onclick="doMergeAndUpload()" disabled>📤 合并投稿</button>
</div>

<script>
let groups = [], selectedKeys = new Set();
let serverMergedFiles = [], uploadFileNames = [];
let uploadSelectedKeys = new Set();
let pollTimer = null, authToken = '', pollingActive = false;
let prevStatus = '';
let pollFailCount = 0;
let uploadShowAll = false;  // 待投稿列表是否展开全部

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 2500);
}

// HTML 转义（防止 XSS 攻击）
function escHtml(s) {
  if (!s) return '';
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function api(method, path, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json', 'X-Token': authToken } };
  if (body) opts.body = JSON.stringify(body);
  try {
    const res = await fetch(path, opts);
    const data = await res.json();
    if (res.status === 401 || (data && data.error === '未授权，请先登录')) {
      saveToken(''); showLogin();
      return null;
    }
    return data;
  } catch (e) { return null; }
}

// token 只保存在内存 + sessionStorage（本会话标签页内）；跨刷新持久登录由 HttpOnly Cookie 承担。
// 不在 URL hash / localStorage / 普通 Cookie 中保存任何凭据。
function saveToken(token) {
  authToken = token || '';
  try {
    if (authToken) sessionStorage.setItem('vmSessionToken', authToken);
    else sessionStorage.removeItem('vmSessionToken');
  } catch(e) {}
  // 清理旧版本遗留的明文 token 存储
  try { localStorage.removeItem('vmToken'); } catch(e) {}
  document.cookie = 'vmToken=;max-age=0;path=/';
  if (location.hash && location.hash.indexOf('token=') !== -1) {
    history.replaceState(null, '', location.pathname + location.search);
  }
}
function loadToken() {
  try { return sessionStorage.getItem('vmSessionToken') || ''; } catch(e) { return ''; }
}

// === 登录 ===
function showLogin() {
  stopPolling();
  document.getElementById('loginPage').classList.remove('hidden');
  document.getElementById('mainPage').classList.add('hidden');
  document.getElementById('bottomBar').classList.add('hidden');
}
function showMain() {
  document.getElementById('loginPage').classList.add('hidden');
  document.getElementById('mainPage').classList.remove('hidden');
  document.getElementById('bottomBar').classList.remove('hidden');
}
async function doLogin() {
  var pwdEl = document.getElementById('passwordInput');
  if (!pwdEl) { alert('错误：找不到密码输入框'); return; }
  var pwd = pwdEl.value;
  try {
    const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pwd }) });
    const data = await res.json();
    if (data.success) { pwdEl.value = ''; saveToken(data.token || ''); showMain(); updateStatus(); startPolling(); setTimeout(doScan, 300); }
    else { toast(data.error || '登录失败'); }
  } catch (e) { toast('连接失败'); }
}
// 自动登录
function enterPanel(token) {
  saveToken(token || '');
  showMain();
  updateStatus();
  startPolling();
  setTimeout(doScan, 300);
}
(function() {
  try { localStorage.removeItem('vmToken'); } catch(e) {}
  document.cookie = 'vmToken=;max-age=0;path=/';
  const saved = loadToken();
  // 服务端通过 X-Token 或 HttpOnly Cookie 校验随机 Session Token
  fetch('/api/auth-status', { headers: saved ? { 'X-Token': saved } : {} })
    .then(function(r) { return r.json(); })
    .then(function(d) {
      if (!d) { showLogin(); return; }
      if (d.needPassword === false || d.valid) { enterPanel(saved); return; }
      if (saved) saveToken('');
      showLogin();
    })
    .catch(function() { showLogin(); });
})();

// === Tab 切换 ===
function switchTab(tab) {
  var tabs = ['groups','upload','settings'];
  document.querySelectorAll('.tab').forEach((t, i) => t.classList.toggle('active', tabs[i] === tab));
  document.getElementById('tabGroups').classList.toggle('hidden', tab !== 'groups');
  document.getElementById('tabUpload').classList.toggle('hidden', tab !== 'upload');
  document.getElementById('tabSettings').classList.toggle('hidden', tab !== 'settings');
  document.getElementById('bottomBar').style.display = tab === 'groups' ? 'flex' : 'none';
  if (tab === 'upload') loadMergedFiles();
  if (tab === 'settings') loadSettings();
}

// === 状态更新（核心：增强版进度显示） ===
async function updateStatus() {
  try {
    const data = await api('GET', '/api/status');
    if (!data) return;
    const card = document.getElementById('statusCard');
    const el = document.getElementById('statusText');
    const detail = document.getElementById('statusDetail');
    const bar = document.getElementById('progressBar');
    const fill = document.getElementById('progressFill');
    const pctText = document.getElementById('progressText');
    const uploadArea = document.getElementById('uploadStatusArea');

    // 同步投稿文件名列表
    if (data.uploadFileNames) uploadFileNames = data.uploadFileNames;
    // 已移除 mergedBanner 更新

    // 状态显示
    card.className = 'card status-bar';
    if (data.status === 'idle') {
      if (prevStatus === 'merging' && data.mergedFilesCount > 0) {
        // 合并刚完成
        el.textContent = '合并完成！';
        detail.textContent = '已生成 ' + data.mergedFilesCount + ' 个文件，可以投稿';
        card.classList.add('status-done');
      } else if (prevStatus === 'uploading' && data.uploadDone) {
        el.textContent = '投稿完成！';
        detail.textContent = '视频已成功投稿到B站';
        card.classList.add('status-done');
        uploadArea.innerHTML = '<div class="upload-status done"><div class="title">投稿已完成</div><div class="files">' +
          uploadFileNames.map(f => '<div>' + escHtml(f) + '</div>').join('') + '</div></div>';
      } else {
        el.textContent = '空闲';
        detail.textContent = data.mergedFilesCount > 0 ? '已合并 ' + data.mergedFilesCount + ' 个文件待投稿' : '就绪';
        card.classList.add('status-idle');
      }
      bar.style.display = 'none';
      pctText.style.display = 'none';
      document.getElementById('scanBtn').disabled = false;
      if (data.status === 'idle' && prevStatus !== 'idle') {
        // 状态从忙碌变为空闲时给个提示
        if (prevStatus === 'merging') toast('合并完成！');
        if (prevStatus === 'uploading' && data.uploadDone) toast('投稿完成！');
      }
    }
    else if (data.status === 'scanning') {
      el.textContent = '扫描中...';
      detail.textContent = '正在扫描视频文件';
      card.classList.add('status-scanning');
      bar.style.display = 'block';
      fill.style.width = '50%';
      fill.classList.add('pulse');
      pctText.style.display = 'none';
    }
    else if (data.status === 'merging') {
      el.textContent = '合并中...';
      card.classList.add('status-merging');
      // 显示详细进度信息
      var taskInfo = data.currentMergeTask || '';
      if (data.mergeTotalTasks > 1 && data.mergeConcurrency > 1) {
        detail.textContent = taskInfo + ' · 并发 ' + data.mergeConcurrency;
      } else {
        detail.textContent = taskInfo;
      }
      bar.style.display = 'block';
      fill.style.width = data.mergePercent + '%';
      fill.classList.remove('pulse');
      pctText.style.display = 'block';
      pctText.textContent = data.mergePercent + '%';
      document.getElementById('scanBtn').disabled = true;
    }
    else if (data.status === 'uploading') {
      el.textContent = '投稿中...';
      card.classList.add('status-uploading');
      bar.style.display = 'none';
      pctText.style.display = 'none';
      if (data.uploadDone) {
        detail.textContent = '投稿已完成！';
        uploadArea.innerHTML = '<div class="upload-status done"><div class="title">投稿已完成</div><div class="files">' +
          uploadFileNames.map(f => '<div>' + escHtml(f) + '</div>').join('') + '</div></div>';
      } else {
        detail.textContent = '已打开B站投稿页面，等待插件处理...';
        uploadArea.innerHTML = '<div class="upload-status uploading"><div class="title pulse">等待投稿完成...</div><div class="files">' +
          uploadFileNames.map(f => '<div>' + escHtml(f) + '</div>').join('') + '</div></div>';
      }
      document.getElementById('scanBtn').disabled = true;
    }
    prevStatus = data.status;
    lastStatus = data.status; // 更新全局状态用于智能轮询

    // 底部按钮状态由 renderGroups 和 updateBatchBtn 管理
    pollFailCount = 0;
    var dbanner = document.getElementById('disconnectBanner');
    if (dbanner) dbanner.style.display = 'none';
  } catch (e) {
    pollFailCount++;
    var banner = document.getElementById('disconnectBanner');
    if (pollFailCount > 3 && banner) banner.style.display = 'block';
  }
}


// === 扫描 ===
async function doScan() {
  document.getElementById('scanBtn').disabled = true;
  toast('正在扫描...');
  try {
    const data = await api('POST', '/api/scan');
    if (!data) { toast('连接中断或请求失败，请检查电脑端状态'); return; }
    if (data.error) { toast(data.error); return; }
    groups = data.groups || []; selectedKeys.clear(); renderGroups(); updateBatchBtn();
    toast('扫描完成，共 ' + groups.length + ' 个分组');
  } catch (e) { toast('扫描失败'); } finally {
    document.getElementById('scanBtn').disabled = false;
  }
}

// === 分组渲染 ===
// 日期筛选状态：'all' 或 'YYYY-MM-DD'
var groupDateFilter = 'all';

function todayStr() {
  var d = new Date();
  var p = function(n) { return n < 10 ? '0' + n : '' + n; };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
// 2026-12-04 → 12-04（今天再加个标记）
function dateChipLabel(date) {
  if (!date || date === '未知日期') return '未知日期';
  var m = date.match(/^(\\d{4})-(\\d{2})-(\\d{2})$/);
  if (!m) return date;
  var label = m[2] + '-' + m[3];
  if (date === todayStr()) label += ' 今天';
  return label;
}
function groupDates() {
  var map = {};
  groups.forEach(function(g) {
    var d = g.date || '未知日期';
    if (!map[d]) map[d] = { date: d, count: 0 };
    map[d].count++;
  });
  var arr = Object.keys(map).map(function(k) { return map[k]; });
  arr.sort(function(a, b) {
    if (a.date === '未知日期') return 1;
    if (b.date === '未知日期') return -1;
    return b.date.localeCompare(a.date);
  });
  return arr;
}
function visibleGroups() {
  if (groupDateFilter === 'all') return groups;
  return groups.filter(function(g) { return (g.date || '未知日期') === groupDateFilter; });
}
function setDateFilter(date) {
  if (groupDateFilter === date) return;
  groupDateFilter = date;
  selectedKeys.clear();  // 切换日期后清空勾选，避免误合并看不见的分组
  renderGroups();
  updateBatchBtn();
}
function renderDateFilter() {
  var el = document.getElementById('dateFilter');
  var dates = groupDates();
  if (groups.length === 0) { el.innerHTML = ''; return; }
  // 当前筛选的日期已经不存在了（比如刚合并完），回到「全部」
  var exists = dates.some(function(d) { return d.date === groupDateFilter; });
  if (groupDateFilter !== 'all' && !exists) groupDateFilter = 'all';

  var html = '<div class="date-chip' + (groupDateFilter === 'all' ? ' active' : '') + '" data-date="all">全部<span class="cnt">' + groups.length + '</span></div>';
  html += dates.map(function(d) {
    return '<div class="date-chip' + (groupDateFilter === d.date ? ' active' : '') + '" data-date="' + escHtml(d.date) + '">' + escHtml(dateChipLabel(d.date)) + '<span class="cnt">' + d.count + '</span></div>';
  }).join('');
  el.innerHTML = html;
  el.onclick = function(e) {
    var chip = e.target && e.target.closest ? e.target.closest('.date-chip') : null;
    if (chip && el.contains(chip)) setDateFilter(chip.getAttribute('data-date'));
  };
}
// 已按日期筛选时，标题里的日期前缀就不重复显示了
function displayGroupName(g) {
  var name = g.folderName || '';
  if (groupDateFilter !== 'all' && g.date && name.indexOf(g.date) === 0) {
    name = name.slice(g.date.length).trim();
  }
  return name || g.folderName || '';
}

function renderGroups() {
  renderDateFilter();
  var el = document.getElementById('groupList');
  var list = visibleGroups();
  var countEl = document.getElementById('groupCount');
  var selectAllEl = document.getElementById('selectAllWrap');

  if (countEl) {
    countEl.textContent = groupDateFilter === 'all'
      ? '共 ' + groups.length + ' 组'
      : '筛选 ' + list.length + '/' + groups.length + ' 组';
  }
  if (selectAllEl) {
    var allChecked = list.length > 0 && list.every(function(g) { return selectedKeys.has(g.key); });
    selectAllEl.textContent = allChecked ? '取消全选' : '全选';
  }

  if (groups.length === 0) { el.innerHTML = '<div class="empty">没有发现可合并的视频</div>'; return; }
  if (list.length === 0) { el.innerHTML = '<div class="empty">这天没有待合并的分组</div>'; return; }

  el.innerHTML = list.map(function(g) {
    const sizeMB = (g.totalSize / 1024 / 1024).toFixed(0);
    const checked = selectedKeys.has(g.key) ? 'checked' : '';
    return '<div class="group-item">' +
      '<input type="checkbox" class="group-check" data-key="' + escHtml(g.key) + '" ' + checked + '>' +
      '<div class="group-info" data-key="' + escHtml(g.key) + '" style="cursor:pointer">' +
        '<div class="group-name">' + escHtml(displayGroupName(g)) + '</div>' +
        '<div class="group-meta">' + g.fileCount + ' 个文件 | ' + sizeMB + ' MB</div>' +
      '</div>' +
    '</div>';
  }).join('');
  // 事件委托：从 data-* 读取数据作为字符串参数，绝不拼进内联 JS
  el.onchange = function(e) {
    var cb = e.target;
    if (cb && cb.classList && cb.classList.contains('group-check')) {
      toggleSelect(cb.getAttribute('data-key'), cb.checked);
    }
  };
  el.onclick = function(e) {
    var info = e.target && e.target.closest ? e.target.closest('.group-info') : null;
    if (info && el.contains(info)) doMergeByKey(info.getAttribute('data-key'));
  };
}

function toggleSelect(key, checked) {
  if (checked) selectedKeys.add(key); else selectedKeys.delete(key);
  updateBatchBtn();
}
function toggleSelectAll() {
  var list = visibleGroups();
  var allChecked = list.length > 0 && list.every(function(g) { return selectedKeys.has(g.key); });
  list.forEach(function(g) {
    if (allChecked) selectedKeys.delete(g.key); else selectedKeys.add(g.key);
  });
  renderGroups(); updateBatchBtn();
}
function updateBatchBtn() {
  const hasSelection = selectedKeys.size > 0
  document.getElementById('batchMergeBtn').disabled = !hasSelection
  document.getElementById('mergeUploadBtn').disabled = !hasSelection
}

// === 合并 ===
async function doMergeByKey(key) {
  var g = null;
  for (var i = 0; i < groups.length; i++) { if (groups[i].key === key) { g = groups[i]; break; } }
  if (!g) return;
  if (!confirm('确定立即合并「' + (g.folderName || g.title || '该分组') + '」？共 ' + g.fileCount + ' 个片段，合并期间请保持连接')) return;
  toast('开始合并: ' + g.folderName);
  try {
    const data = await api('POST', '/api/merge', { groupKey: g.key });
    if (!data) { toast('连接中断，请到状态区确认电脑端合并进度'); return; }
    if (data.error) { toast(data.error); return; }
    groups = data.groups || []; selectedKeys.clear(); renderGroups(); updateBatchBtn();
    toast('合并完成！');
  } catch (e) { toast('合并失败'); }
}

async function doBatchMerge() {
  if (selectedKeys.size === 0) { toast('请先选择分组'); return; }
  if (!confirm('确定批量合并 ' + selectedKeys.size + ' 个分组？')) return;
  toast('开始批量合并...');
  try {
    const data = await api('POST', '/api/merge/batch', { groupKeys: Array.from(selectedKeys) });
    if (!data) { toast('连接中断，请到状态区确认电脑端合并进度'); return; }
    if (data.error) { toast(data.error); return; }
    groups = data.groups || []; selectedKeys.clear(); renderGroups(); updateBatchBtn();
    if (data.failedGroups && data.failedGroups.length > 0) {
      toast('合并完成，' + data.failedGroups.length + ' 个分组失败：' + data.failedGroups[0].folderName);
    } else {
      toast('批量合并完成！');
    }
  } catch (e) { toast('批量合并失败'); }
}

// 合并并跳转到投稿页
async function doMergeAndUpload() {
  if (selectedKeys.size === 0) { toast('请先选择分组'); return; }
  if (!confirm('确定合并 ' + selectedKeys.size + ' 个分组并投稿？')) return;

  // 记录合并前的文件名，作为兜底投稿的筛选依据
  await loadMergedFiles();
  var oldNames = new Set(serverMergedFiles.map(function(f) { return f.name; }));

  toast('正在合并...');
  try {
    // autoUpload：合并完成后由电脑端自己打开投稿页。
    // 这样即使手机中途锁屏/切后台导致这条请求断掉，电脑端也会照常投稿。
    const data = await api('POST', '/api/merge/batch', {
      groupKeys: Array.from(selectedKeys),
      autoUpload: true
    });

    // data 为 null = 请求在网络层断掉了（合并本身已在电脑端跑完，见下方兜底）
    if (!data) {
      toast('合并已完成，但连接中断，请到投稿页手动投稿');
      await loadMergedFiles();
      switchTab('upload');
      return;
    }
    if (data.error) { toast(data.error); return; }
    groups = data.groups || []; selectedKeys.clear(); renderGroups(); updateBatchBtn();

    // 合并完成后，重新加载已合并文件
    await loadMergedFiles();

    // 电脑端已自动投稿并打开投稿页
    if (data.uploaded) {
      toast('已打开B站投稿页面');
      switchTab('upload');
      return;
    }
    if (data.uploadError) {
      toast('合并完成，但投稿失败：' + data.uploadError);
      switchTab('upload');
      return;
    }

    // 兜底：电脑端没有自动投稿（旧版本），按本次新增文件手动投稿
    var newFiles = serverMergedFiles.filter(function(f) { return !oldNames.has(f.name); });
    if (newFiles.length === 0) { toast('合并完成，未发现新增文件'); switchTab('upload'); return; }

    toast('正在投稿 ' + newFiles.length + ' 个文件...');
    var uploadRes = await api('POST', '/api/upload', { fileNames: newFiles.map(function(f) { return f.name; }) });
    if (!uploadRes || uploadRes.error) { toast('合并完成，投稿失败，请到投稿页手动投稿'); switchTab('upload'); return; }
    toast('已打开B站投稿页面');
    switchTab('upload');
  } catch (e) { toast('操作失败'); }
}

// === 投稿（底部栏按钮：跳转到投稿Tab） ===
function doUpload() {
  switchTab('upload');
}

// === 投稿Tab：加载合并文件列表（扫描输出文件夹） ===
async function loadMergedFiles() {
  try {
    const data = await api('GET', '/api/merged-files');
    if (!data) return;
    serverMergedFiles = data.files || [];
    uploadSelectedKeys.clear();
    uploadShowAll = false;  // 重置折叠状态
    renderUploadList();
  } catch (e) {}
}

function formatMtime(ms) {
  if (!ms) return '';
  var d = new Date(ms);
  var pad = function(n) { return n < 10 ? '0' + n : '' + n; };
  return (d.getMonth()+1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

// 从文件名提取显示名，兼容新旧两种格式：
// 新：95老阿姨_2026-07-09.mp4 → 95老阿姨 (2026-07-09)
// 旧：2026-07-09_95老阿姨_2026-07-10_135840_合并版.mp4 → 2026-07-09 95老阿姨
function formatUploadName(fileName) {
  // 新格式：Title_YYYY-MM-DD.mp4 或 Title_YYYY-MM-DD_HHMMSS.mp4（带场次开始时间）
  var m = fileName.match(/^(.+?)_(\d{4}-\d{2}-\d{2})(?:_(\d{2})(\d{2})\d{2})?\.mp4$/i);
  if (m) {
    var timeSuffix = (m[3] && m[4]) ? ' ' + m[3] + ':' + m[4] : '';
    return m[1] + ' (' + m[2] + timeSuffix + ')';
  }
  // 旧格式：YYYY-MM-DD_Title_...
  m = fileName.match(/^(\d{4}-\d{2}-\d{2})_(.+?)_/);
  if (m) return m[1] + ' ' + m[2];
  return fileName.replace(/\.mp4$/i, '');
}

function renderUploadList() {
  var el = document.getElementById('uploadFileList');
  if (serverMergedFiles.length === 0) {
    el.innerHTML = '<div class="empty">暂无已合并文件，请先合并</div>';
    document.getElementById('uploadSelectedBtn').disabled = true;
    return;
  }

  var MAX_VISIBLE = 8;
  var total = serverMergedFiles.length;
  var showAll = uploadShowAll || total <= MAX_VISIBLE;
  var visibleFiles = showAll ? serverMergedFiles : serverMergedFiles.slice(0, MAX_VISIBLE);

  var html = visibleFiles.map(function(f, i) {
    var checked = uploadSelectedKeys.has(i) ? 'checked' : '';
    return '<div class="group-item">' +
      '<input type="checkbox" class="group-check" data-idx="' + i + '" ' + checked + '>' +
      '<div class="group-info"><div class="group-name">' + escHtml(formatUploadName(f.name)) + '</div><div class="group-meta">' + formatMtime(f.mtime) + '</div></div>' +
      '<span class="preview-btn" data-name="' + escHtml(f.name) + '" style="font-size:18px;padding:8px;cursor:pointer;flex-shrink:0" title="预览">▶️</span>' +
    '</div>';
  }).join('');

  // 超出限制时追加展开/收起按钮
  if (total > MAX_VISIBLE) {
    var remaining = total - MAX_VISIBLE;
    html += '<div class="upload-expand" onclick="toggleUploadExpand()">' +
      (uploadShowAll
        ? '▲ 收起列表'
        : '▼ 展开全部（还有 ' + remaining + ' 个文件）') +
      '</div>';
  }

  el.innerHTML = html;
  el.onchange = function(e) {
    var cb = e.target;
    if (cb && cb.classList && cb.classList.contains('group-check')) {
      toggleUploadSelect(Number(cb.getAttribute('data-idx')), cb.checked);
    }
  };
  el.onclick = function(e) {
    var btn = e.target && e.target.closest ? e.target.closest('.preview-btn') : null;
    if (btn && el.contains(btn)) openVideoPreview(btn.getAttribute('data-name'));
  };
  document.getElementById('uploadSelectedBtn').disabled = uploadSelectedKeys.size === 0;
}

function toggleUploadExpand() {
  uploadShowAll = !uploadShowAll;
  renderUploadList();
}

function openVideoPreview(name) {
  // 同源 video 标签自动携带 HttpOnly Cookie，不把 token 放进 URL
  var url = '/api/video-stream?name=' + encodeURIComponent(name);
  var overlay = document.getElementById('videoPlayerOverlay');
  var video = document.getElementById('videoPlayer');
  video.src = url;
  overlay.style.display = 'flex';
  document.body.style.overflow = 'hidden';
}
function closeVideoPreview() {
  var overlay = document.getElementById('videoPlayerOverlay');
  var video = document.getElementById('videoPlayer');
  video.pause();
  video.src = '';
  overlay.style.display = 'none';
  document.body.style.overflow = '';
}

function toggleUploadSelect(index, checked) {
  if (checked) uploadSelectedKeys.add(index); else uploadSelectedKeys.delete(index);
  document.getElementById('uploadSelectedBtn').disabled = uploadSelectedKeys.size === 0;
}

function toggleUploadSelectAll() {
  if (uploadSelectedKeys.size === serverMergedFiles.length) {
    uploadSelectedKeys.clear();
  } else {
    for (var i = 0; i < serverMergedFiles.length; i++) uploadSelectedKeys.add(i);
  }
  renderUploadList();
}

async function doUploadSelected() {
  if (uploadSelectedKeys.size === 0) { toast('请先选择文件'); return; }
  var names = [];
  uploadSelectedKeys.forEach(function(i) { names.push(serverMergedFiles[i].name); });
  if (!confirm('确定投稿 ' + names.length + ' 个文件？')) return;
  toast('正在投稿...');
  try {
    var data = await api('POST', '/api/upload', { fileNames: names });
    if (data && data.error) { toast(data.error); return; }
    toast('已打开B站投稿页面');
    uploadSelectedKeys.clear();
    await loadMergedFiles();
  } catch (e) { toast('投稿失败'); }
}

// === 设置 ===
async function loadSettings() {
  const el = document.getElementById('settingsContent');
  try {
    const data = await api('GET', '/api/config');
    if (!data || data.error) { el.innerHTML = '<div class="empty">设置加载失败，请重新打开设置页重试</div>'; return; }
    el.innerHTML =
      '<div class="setting-row"><label>扫描间隔(小时)</label><input type="number" id="cfgInterval" value="' + (data.maxIntervalHours || 2.5) + '" step="0.5" min="${CONFIG_LIMITS.maxIntervalHours.min}" max="${CONFIG_LIMITS.maxIntervalHours.max}"></div>' +
      '<div class="setting-row"><label>并发数</label><input type="number" id="cfgConcurrency" value="' + (data.concurrency || 3) + '" min="${CONFIG_LIMITS.concurrency.min}" max="${CONFIG_LIMITS.concurrency.max}"></div>' +
      '<div class="setting-row"><label>插件联动</label><select id="cfgPlugin"><option value="true" ' + (data.pluginLinkage ? 'selected' : '') + '>开</option><option value="false" ' + (!data.pluginLinkage ? 'selected' : '') + '>关</option></select></div>' +
      '<div class="setting-row"><label>自动打开文件夹</label><select id="cfgOpenFolder"><option value="true" ' + (data.autoOpenFolder ? 'selected' : '') + '>开</option><option value="false" ' + (!data.autoOpenFolder ? 'selected' : '') + '>关</option></select></div>' +
      '<div class="setting-row"><label>自动打开网站</label><select id="cfgOpenWeb"><option value="true" ' + (data.autoOpenWebsite ? 'selected' : '') + '>开</option><option value="false" ' + (!data.autoOpenWebsite ? 'selected' : '') + '>关</option></select></div>' +
      '<div class="setting-row"><label>投稿后关闭App</label><select id="cfgCloseApp"><option value="true" ' + (data.autoCloseApp ? 'selected' : '') + '>开</option><option value="false" ' + (!data.autoCloseApp ? 'selected' : '') + '>关</option></select></div>' +
      '<div class="setting-row"><label>后台运行</label><select id="cfgBackground"><option value="true" ' + (data.runInBackground ? 'selected' : '') + '>开</option><option value="false" ' + (!data.runInBackground ? 'selected' : '') + '>关</option></select></div>' +
      '<div style="margin-top:16px"><button class="btn btn-primary btn-block" onclick="saveSettings()">保存设置</button></div>';
  } catch (e) {}
}

async function saveSettings() {
  try {
    const cfg = {
      maxIntervalHours: Math.min(${CONFIG_LIMITS.maxIntervalHours.max}, Math.max(${CONFIG_LIMITS.maxIntervalHours.min}, parseFloat(document.getElementById('cfgInterval').value) || 2.5)),
      concurrency: Math.min(${CONFIG_LIMITS.concurrency.max}, Math.max(${CONFIG_LIMITS.concurrency.min}, parseInt(document.getElementById('cfgConcurrency').value) || 3)),
      pluginLinkage: document.getElementById('cfgPlugin').value === 'true',
      autoOpenFolder: document.getElementById('cfgOpenFolder').value === 'true',
      autoOpenWebsite: document.getElementById('cfgOpenWeb').value === 'true',
      autoCloseApp: document.getElementById('cfgCloseApp').value === 'true',
      runInBackground: document.getElementById('cfgBackground').value === 'true'
    };
    const data = await api('POST', '/api/config', cfg);
    if (data && data.success) toast('设置已保存'); else toast('保存失败');
  } catch (e) { toast('保存失败'); }
}

// === 轮询（只在登录后运行；401/登出立即彻底停止，杜绝登录页 401 死循环） ===
var lastStatus = '';
function startPolling() {
  if (pollingActive) return;
  pollingActive = true;
  function poll() {
    if (!pollingActive) return;
    updateStatus().then(function() {
      if (!pollingActive) return;
      // 根据状态决定下次轮询间隔
      var interval = 1000; // 默认1秒
      if (lastStatus === 'idle') interval = 3000; // 空闲时3秒
      else if (lastStatus === 'uploading') interval = 2000; // 投稿中2秒
      pollTimer = setTimeout(poll, interval);
    });
  }
  poll();
}
function stopPolling() {
  pollingActive = false;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}
// 页面可见且已登录进入主面板时才恢复轮询
document.addEventListener('visibilitychange', function() {
  var mainVisible = !document.getElementById('mainPage').classList.contains('hidden');
  if (!document.hidden && mainVisible) startPolling();
  else if (document.hidden) stopPolling();
});
</script>
</body>
</html>`
  return mobileHtmlCache
}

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
