// fileServer.ts - 本地文件服务器：给 Chrome 插件提供合并后的视频文件（仅 127.0.0.1）
// 从 index.ts 拆出；含文件注册/过期清理、Range 支持、投稿完成信号状态。

import { createServer, Server } from 'http'
import { createReadStream } from 'fs'
import { stat } from 'fs/promises'
import { extname, basename } from 'path'
import { createHash } from 'crypto'
import { loadConfig } from './config'
import { isPathUnderBases } from './pathUtils'
import { parseRange } from './httpUtils'

let fileServer: Server | null = null
let fileServerPort = 0
const servedFiles = new Map<string, { filePath: string; lastAccess: number }>() // fileId -> { filePath, lastAccess }

// ============ 投稿完成信号（插件 / CDP 共用） ============

let uploadDone = false
let uploadDoneTimer: NodeJS.Timeout | null = null
const UPLOAD_DONE_TIMEOUT = 15 * 60 * 1000 // 15分钟超时自动重置，防止状态卡死

export function getUploadDone(): boolean {
  return uploadDone
}

/** 新一轮投稿开始时清除旧状态 */
export function resetUploadDone(): void {
  uploadDone = false
  if (uploadDoneTimer) { clearTimeout(uploadDoneTimer); uploadDoneTimer = null }
}

/** 标记投稿完成（带超时自动重置） */
export function markUploadDone(): void {
  uploadDone = true
  if (uploadDoneTimer) clearTimeout(uploadDoneTimer)
  uploadDoneTimer = setTimeout(() => {
    uploadDone = false
    uploadDoneTimer = null
    console.log('[FileServer] 投稿完成状态超时，已自动重置')
  }, UPLOAD_DONE_TIMEOUT)
}

/** 当前已注册供插件下载的文件路径（自动清理的投稿保护用） */
export function getServedFilePaths(): string[] {
  return Array.from(servedFiles.values()).map((v) => v.filePath)
}

/** 启动本地文件服务器（如果还没启动） */
function ensureFileServer(): Promise<number> {
  if (fileServer) return Promise.resolve(fileServerPort)
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')

      // 处理插件完成信号
      if (url.searchParams.get('signal') === 'done') {
        markUploadDone()
        console.log('[FileServer] 收到插件完成信号')
        res.writeHead(200, {
          'Access-Control-Allow-Origin': '*',
          'Content-Type': 'text/plain'
        })
        res.end('OK')
        return
      }

      const fileId = url.searchParams.get('fileId')
      if (!fileId || !servedFiles.has(fileId)) {
        res.writeHead(404)
        res.end('File not found')
        return
      }
      const fileInfo = servedFiles.get(fileId)!
      fileInfo.lastAccess = Date.now() // 更新访问时间
      const filePath = fileInfo.filePath
      try {
        const st = await stat(filePath)
        const ext = extname(filePath).toLowerCase()
        const mime = ext === '.mp4' ? 'video/mp4' : 'application/octet-stream'
        // Range 支持：插件/播放器拖动、断点续传不必整文件重传
        const parsed = parseRange(req.headers.range, st.size)
        if (parsed === 'invalid') {
          res.writeHead(416, { 'Content-Range': `bytes */${st.size}`, 'Access-Control-Allow-Origin': '*' })
          res.end('Range Not Satisfiable')
          return
        }
        const streamOpts = { highWaterMark: 1024 * 1024 }
        if (parsed) {
          res.writeHead(206, {
            'Content-Type': mime,
            'Content-Length': parsed.end - parsed.start + 1,
            'Content-Range': `bytes ${parsed.start}-${parsed.end}/${st.size}`,
            'Accept-Ranges': 'bytes',
            'Access-Control-Allow-Origin': '*'
          })
        } else {
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Length': st.size,
            'Access-Control-Allow-Origin': '*',
            'Accept-Ranges': 'bytes'
          })
        }
        const stream = parsed
          ? createReadStream(filePath, { ...streamOpts, start: parsed.start, end: parsed.end })
          : createReadStream(filePath, streamOpts)
        stream.on('error', (err) => {
          console.error('[FileServer] 读取文件失败:', err.message)
          if (!res.headersSent) res.writeHead(500)
          res.end()
        })
        req.on('close', () => stream.destroy())
        stream.pipe(res)
      } catch (err) {
        console.error('[FileServer] 文件访问异常:', (err as Error).message)
        if (!res.headersSent) res.writeHead(404)
        res.end('File not found')
      }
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

/** 注册文件并返回访问 URL（只允许输出目录内的文件，防止任意磁盘文件被暴露给本机 HTTP） */
export async function registerFileForServe(filePath: string): Promise<string> {
  const cfg = loadConfig()
  if (!cfg.outputFolder || !isPathUnderBases(filePath, [cfg.outputFolder])) {
    throw new Error('只能注册输出目录内的文件')
  }
  const port = await ensureFileServer()
  const fileId = createHash('sha256').update(filePath).digest('hex').slice(0, 16)
  servedFiles.set(fileId, { filePath, lastAccess: Date.now() })
  const fileName = basename(filePath)
  return `http://127.0.0.1:${port}/?fileId=${fileId}&name=${encodeURIComponent(fileName)}`
}

/** 清理过期的文件注册（30分钟未访问） */
function cleanupServedFiles(): void {
  const now = Date.now()
  const MAX_AGE = 30 * 60 * 1000 // 30分钟
  for (const [fileId, info] of servedFiles.entries()) {
    if (now - info.lastAccess > MAX_AGE) {
      servedFiles.delete(fileId)
    }
  }
}
// 每小时清理一次过期文件注册（退出时清除）
const servedFilesCleanupTimer = setInterval(cleanupServedFiles, 60 * 60 * 1000)

/** 停止文件服务器与相关定时器（应用退出时调用） */
export function stopFileServer(): void {
  clearInterval(servedFilesCleanupTimer)
  resetUploadDone()
  if (fileServer) {
    fileServer.close()
    fileServer = null
    fileServerPort = 0
  }
  servedFiles.clear()
}