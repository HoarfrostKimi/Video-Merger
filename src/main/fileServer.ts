// fileServer.ts - 本地文件服务器：给 Chrome 扩展提供合并后的视频文件（仅 127.0.0.1）
// 安全设计：随机 fileId（128-bit）+ 每文件下载 token（192-bit）+ 一次性批次完成令牌 doneToken（256-bit），
// 校验 Host 防 DNS rebinding，CORS 仅允许 https://member.bilibili.com；signal=done 必须携带有效批次令牌且单次消费。
// 本模块不 import electron，可独立测试。

import { createServer, Server, IncomingMessage, ServerResponse } from 'http'
import { createReadStream } from 'fs'
import { stat } from 'fs/promises'
import { extname, basename } from 'path'
import { randomBytes } from 'crypto'
import { loadConfig } from './config'
import { isPathUnderBases } from './pathUtils'
import { parseRange } from './httpUtils'
import { safeEqualString } from './authUtils'

let fileServer: Server | null = null
let fileServerPort = 0

interface ServedFileEntry {
  filePath: string
  downloadToken: string
  doneToken: string
  lastAccess: number
}
interface BatchEntry {
  fileIds: Set<string>
  lastAccess: number
}

const servedFiles = new Map<string, ServedFileEntry>() // fileId -> entry
const activeBatches = new Map<string, BatchEntry>() // doneToken -> batch

const ALLOWED_EXTENSION_ORIGIN = 'https://member.bilibili.com'

// ============ 投稿完成信号（插件 / CDP 共用） ============

let uploadDone = false
let uploadDoneTimer: NodeJS.Timeout | null = null
const UPLOAD_DONE_TIMEOUT = 10 * 60 * 1000 // 与桌面/手机端轮询超时统一为 10 分钟，自动重置

export function getUploadDone(): boolean {
  return uploadDone
}

/** 新一轮投稿开始时清除旧状态 */
export function resetUploadDone(): void {
  uploadDone = false
  if (uploadDoneTimer) { clearTimeout(uploadDoneTimer); uploadDoneTimer = null }
}

/**
 * 标记投稿完成（带超时自动重置）。
 * - CDP 主进程内部调用：不传 token，直接标记；
 * - 扩展 HTTP 调用：必须传入有效批次 doneToken，单次消费后立即从 activeBatches 移除（防重放）。
 */
export function markUploadDone(batchDoneToken?: string): boolean {
  if (batchDoneToken !== undefined) {
    if (!activeBatches.has(batchDoneToken)) return false
    activeBatches.delete(batchDoneToken) // 一次性消费
  }
  uploadDone = true
  if (uploadDoneTimer) clearTimeout(uploadDoneTimer)
  uploadDoneTimer = setTimeout(() => {
    uploadDone = false
    uploadDoneTimer = null
    console.log('[FileServer] 投稿完成状态超时，已自动重置')
  }, UPLOAD_DONE_TIMEOUT)
  return true
}

/** 当前已注册供插件下载的文件路径（自动清理的投稿保护用） */
export function getServedFilePaths(): string[] {
  return Array.from(servedFiles.values()).map((v) => v.filePath)
}

function isHostAllowed(req: IncomingMessage): boolean {
  if (!fileServerPort) return false
  const host = String(req.headers.host || '').toLowerCase()
  return host === `127.0.0.1:${fileServerPort}`
}

/** 校验 Origin：无 Origin（本地非浏览器客户端）允许；有 Origin 仅允许 B 站投稿源 */
function checkOrigin(req: IncomingMessage): { ok: boolean; corsOrigin: string | null } {
  const origin = req.headers.origin
  if (origin === undefined || origin === '') return { ok: true, corsOrigin: null }
  if (origin === ALLOWED_EXTENSION_ORIGIN) return { ok: true, corsOrigin: ALLOWED_EXTENSION_ORIGIN }
  return { ok: false, corsOrigin: null }
}

function baseCorsHeaders(corsOrigin: string | null): Record<string, string> {
  if (!corsOrigin) return { 'X-Content-Type-Options': 'nosniff' }
  return {
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Private-Network': 'true',
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff'
  }
}

function findAuthorizedFile(url: URL): { fileId: string; entry: ServedFileEntry } | null {
  const fileId = url.searchParams.get('fileId') || ''
  const token = url.searchParams.get('token') || ''
  if (!/^[0-9a-f]{32}$/.test(fileId) || !token) return null
  const entry = servedFiles.get(fileId)
  if (!entry || !safeEqualString(entry.downloadToken, token)) return null
  return { fileId, entry }
}

/** 启动本地文件服务器（如果还没启动） */
function ensureFileServer(): Promise<number> {
  if (fileServer) return Promise.resolve(fileServerPort)
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      // 顶层兜底：任何同步/异步异常都尽量回 500，绝不让请求悬挂或成为未处理拒绝
      void handleFileRequest(req, res).catch((err) => {
        console.error('[FileServer] 请求处理异常:', (err as Error)?.message || err)
        try {
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
          if (!res.writableEnded) res.end('Internal Server Error')
        } catch { /* socket 已断开 */ }
      })
    })

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr && typeof addr === 'object') {
        fileServer = server
        fileServerPort = addr.port
        console.log('[FileServer] 已启动，端口:', fileServerPort)
        resolve(fileServerPort)
      } else {
        reject(new Error('无法获取服务器端口'))
      }
    })
    server.on('error', reject)
  })
}

async function handleFileRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const sendText = (status: number, text: string, corsOrigin: string | null = null, extra: Record<string, string> = {}) => {
    if (res.writableEnded) return
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...baseCorsHeaders(corsOrigin), ...extra })
    res.end(text)
  }

  // Host 校验防 DNS rebinding（必须直接访问 127.0.0.1:<实际端口>）
  if (!isHostAllowed(req)) {
    sendText(403, 'Forbidden Host')
    return
  }
  const originCheck = checkOrigin(req)
  if (!originCheck.ok) {
    sendText(403, 'Forbidden Origin')
    return
  }
  const corsOrigin = originCheck.corsOrigin || ALLOWED_EXTENSION_ORIGIN

  const url = new URL(req.url || '/', 'http://127.0.0.1')

  // 预检：仅放行带合法凭据的 B 站投稿页跨源请求
  if (req.method === 'OPTIONS') {
    const hasFileAuth = !!findAuthorizedFile(url)
    const doneToken = url.searchParams.get('token') || ''
    const hasDoneAuth = url.searchParams.get('signal') === 'done' && activeBatches.has(doneToken)
    if (!hasFileAuth && !hasDoneAuth) {
      sendText(403, 'Forbidden')
      return
    }
    res.writeHead(204, {
      ...baseCorsHeaders(corsOrigin),
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Max-Age': '600'
    })
    res.end()
    return
  }

  // 处理扩展完成信号：必须携带有效的一次性批次 doneToken
  if (url.searchParams.get('signal') === 'done') {
    const doneToken = url.searchParams.get('token') || ''
    if (!doneToken || !markUploadDone(doneToken)) {
      sendText(403, 'Invalid or expired token', corsOrigin)
      return
    }
    console.log('[FileServer] 收到已验证批次的插件完成信号')
    sendText(200, 'OK', corsOrigin)
    return
  }

  const found = findAuthorizedFile(url)
  if (!found) {
    sendText(404, 'File not found')
    return
  }
  const { fileId, entry } = found
  entry.lastAccess = Date.now()
  const batch = activeBatches.get(entry.doneToken)
  if (batch) batch.lastAccess = Date.now()
  const filePath = entry.filePath

  try {
    const st = await stat(filePath)
    if (!st.isFile()) {
      sendText(404, 'File not found', corsOrigin)
      return
    }
    const ext = extname(filePath).toLowerCase()
    const mime = ext === '.mp4' ? 'video/mp4' : 'application/octet-stream'
    const parsed = parseRange(req.headers.range, st.size)
    const commonHeaders = { ...baseCorsHeaders(corsOrigin) }
    if (parsed === 'invalid') {
      res.writeHead(416, { ...commonHeaders, 'Content-Range': `bytes */${st.size}` })
      res.end('Range Not Satisfiable')
      return
    }
    const streamOpts = { highWaterMark: 1024 * 1024 }
    if (parsed) {
      res.writeHead(206, {
        ...commonHeaders,
        'Content-Type': mime,
        'Content-Length': parsed.end - parsed.start + 1,
        'Content-Range': `bytes ${parsed.start}-${parsed.end}/${st.size}`,
        'Accept-Ranges': 'bytes'
      })
    } else {
      res.writeHead(200, {
        ...commonHeaders,
        'Content-Type': mime,
        'Content-Length': st.size,
        'Accept-Ranges': 'bytes'
      })
    }
    const stream = parsed
      ? createReadStream(filePath, { ...streamOpts, start: parsed.start, end: parsed.end })
      : createReadStream(filePath, streamOpts)
    stream.on('error', (err) => {
      console.error('[FileServer] 读取文件失败:', err.message)
      if (!res.headersSent) res.writeHead(500)
      if (!res.writableEnded) res.end()
    })
    req.on('close', () => stream.destroy())
    stream.pipe(res)
  } catch (err) {
    console.error('[FileServer] 文件访问异常:', (err as Error).message)
    if (!res.headersSent) sendText(404, 'File not found', corsOrigin)
  }
}

/** 批量注册文件（同一批次共享一个一次性 doneToken），返回带鉴权参数的完整下载 URL 列表 */
export async function registerFilesForServe(filePaths: string[]): Promise<string[]> {
  if (!Array.isArray(filePaths) || filePaths.length === 0) throw new Error('未指定要注册的文件')
  const cfg = loadConfig()
  for (const fp of filePaths) {
    if (typeof fp !== 'string' || !cfg.outputFolder || !isPathUnderBases(fp, [cfg.outputFolder])) {
      throw new Error('只能注册输出目录内的文件')
    }
  }

  const port = await ensureFileServer()
  // 新批次开始时清除上一轮完成状态，避免上一轮 15 分钟内残留的 true 误关 App
  resetUploadDone()

  const doneToken = randomBytes(32).toString('hex') // 64 hex（256-bit）
  const fileIds = new Set<string>()
  const urls: string[] = []

  for (const fp of filePaths) {
    let fileId = randomBytes(16).toString('hex') // 32 hex（128-bit）
    while (servedFiles.has(fileId)) fileId = randomBytes(16).toString('hex')
    const downloadToken = randomBytes(24).toString('hex') // 48 hex（192-bit）
    const lastAccess = Date.now()
    servedFiles.set(fileId, { filePath: fp, downloadToken, doneToken, lastAccess })
    fileIds.add(fileId)
    const fileName = basename(fp)
    urls.push(
      `http://127.0.0.1:${port}/?fileId=${fileId}&token=${downloadToken}` +
        `&doneToken=${doneToken}&name=${encodeURIComponent(fileName)}`
    )
  }
  activeBatches.set(doneToken, { fileIds, lastAccess: Date.now() })
  return urls
}

/** 注册单个文件并返回访问 URL（兼容保留；批量入口请用 registerFilesForServe） */
export async function registerFileForServe(filePath: string): Promise<string> {
  return (await registerFilesForServe([filePath]))[0]
}

/** 清理过期的文件注册与未完成批次（30分钟未访问） */
function cleanupServedFiles(): void {
  const now = Date.now()
  const MAX_AGE = 30 * 60 * 1000 // 30分钟
  for (const [fileId, info] of servedFiles.entries()) {
    if (now - info.lastAccess > MAX_AGE) servedFiles.delete(fileId)
  }
  for (const [doneToken, batch] of activeBatches.entries()) {
    if (now - batch.lastAccess > MAX_AGE) {
      for (const fileId of batch.fileIds) servedFiles.delete(fileId)
      activeBatches.delete(doneToken)
    }
  }
}

// 每 5 分钟清理一次（原来是每小时一次导致 30 分钟 TTL 实际拖到最久 90 分钟）
const servedFilesCleanupTimer = setInterval(cleanupServedFiles, 5 * 60 * 1000)

/** 停止文件服务器与相关定时器（应用退出时调用） */
export function stopFileServer(): void {
  clearInterval(servedFilesCleanupTimer)
  resetUploadDone()
  if (fileServer) {
    fileServer.close()
    const s = fileServer as Server & { closeAllConnections?: () => void }
    if (typeof s.closeAllConnections === 'function') s.closeAllConnections()
    fileServer = null
    fileServerPort = 0
  }
  servedFiles.clear()
  activeBatches.clear()
}
