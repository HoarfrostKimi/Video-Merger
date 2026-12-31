// daemonMergeSync.ts - 导入常驻录制引擎在 App 关闭期间完成的自动合并结果（daemon-merges.jsonl）
// 纯 Node（不依赖 electron）：按字节偏移增量读取，幂等记录 mergedSessions；旧条目只同步不发通知。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface DaemonMergeEntry {
  at: number
  outputPath: string
  filePaths: string[]
  title?: string
  date?: string
  roomId?: string
  platform?: string
  liveId?: string
}

export interface DaemonMergeImporterOptions {
  userDataDir: string
  /** 合并成功后回调：通常为 recordMergedSessionFromPaths(filePaths) */
  recordMergedSession: (filePaths: string[]) => void
  /** 仅当条目在最近 10 分钟内产生时调用（避免每次启动重复通知历史合并） */
  notify?: (entry: DaemonMergeEntry) => void
  /** 通知新鲜度窗口，默认 10 分钟 */
  notifyWindowMs?: number
  now?: () => number
}

export interface DaemonMergeImportResult {
  imported: number
  notified: number
  skipped: number
}

export interface DaemonMergeImporter {
  logPath: string
  offsetPath: string
  runOnce: () => DaemonMergeImportResult
  /** 测试/维护用：重置已读偏移（下次全量导入，幂等） */
  resetOffset: () => void
}

export function getDaemonMergeLogPath(userDataDir: string): string {
  return join(userDataDir, 'recorder', 'daemon-merges.jsonl')
}

function getOffsetPath(userDataDir: string): string {
  return join(userDataDir, 'recorder', 'daemon-merges.offset.json')
}

/** 解析一行 JSON；字段非法返回 null（不抛） */
export function parseDaemonMergeLine(line: string): DaemonMergeEntry | null {
  const text = line.trim()
  if (!text) return null
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const outputPath = typeof obj.outputPath === 'string' ? obj.outputPath.trim() : ''
  const at = Number(obj.at)
  if (!outputPath || !Number.isFinite(at) || !Array.isArray(obj.filePaths)) return null
  const filePaths = obj.filePaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
  if (filePaths.length === 0) return null
  return {
    at,
    outputPath,
    filePaths,
    title: typeof obj.title === 'string' ? obj.title : undefined,
    date: typeof obj.date === 'string' ? obj.date : undefined,
    roomId: obj.roomId === undefined || obj.roomId === null ? undefined : String(obj.roomId),
    platform: typeof obj.platform === 'string' ? obj.platform : undefined,
    liveId: obj.liveId === undefined || obj.liveId === null ? undefined : String(obj.liveId)
  }
}

export function createDaemonMergeImporter(opts: DaemonMergeImporterOptions): DaemonMergeImporter {
  const logPath = getDaemonMergeLogPath(opts.userDataDir)
  const offsetPath = getOffsetPath(opts.userDataDir)
  const now = opts.now || (() => Date.now())
  const notifyWindowMs = opts.notifyWindowMs ?? 10 * 60 * 1000

  const readOffset = (): number => {
    try {
      if (!existsSync(offsetPath)) return 0
      const raw = JSON.parse(readFileSync(offsetPath, 'utf-8')) as { offset?: unknown }
      const n = Number(raw?.offset)
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
    } catch {
      return 0
    }
  }

  const writeOffset = (offset: number): void => {
    try {
      const dir = dirname(offsetPath)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      const tmp = `${offsetPath}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify({ offset }), 'utf-8')
      renameSync(tmp, offsetPath)
    } catch {
      /* 偏移写失败只影响下次重复导入（幂等），不阻塞 */
    }
  }

  let offset = readOffset()

  return {
    logPath,
    offsetPath,
    resetOffset() {
      offset = 0
      writeOffset(0)
    },
    runOnce(): DaemonMergeImportResult {
      const result: DaemonMergeImportResult = { imported: 0, notified: 0, skipped: 0 }
      if (!existsSync(logPath)) return result
      let buf: Buffer
      try {
        buf = readFileSync(logPath)
      } catch {
        return result
      }
      // 文件被截断/重建：从 0 重新导入（recordMergedSession 幂等）
      if (buf.length < offset) offset = 0
      if (buf.length === offset) return result
      const chunk = buf.subarray(offset).toString('utf-8')
      // 只消费到最后一个换行符，避免把引擎正在写入的半行截断
      const lastNewline = chunk.lastIndexOf('\n')
      if (lastNewline < 0) return result
      const consumedText = chunk.slice(0, lastNewline + 1)
      const consumedBytes = Buffer.byteLength(consumedText, 'utf-8')
      const lines = consumedText.split('\n')
      const current = now()
      for (const line of lines) {
        if (!line.trim()) continue
        const entry = parseDaemonMergeLine(line)
        if (!entry) {
          result.skipped += 1
          continue
        }
        if (!existsSync(entry.outputPath)) {
          result.skipped += 1
          continue
        }
        try {
          opts.recordMergedSession(entry.filePaths)
          result.imported += 1
        } catch {
          result.skipped += 1
          continue
        }
        if (opts.notify && current - entry.at <= notifyWindowMs && current - entry.at >= -60_000) {
          try {
            opts.notify(entry)
            result.notified += 1
          } catch {
            /* 通知失败忽略 */
          }
        }
      }
      // 文件大小可能变化：用本次读取时的实际消费字节推进偏移
      const prevOffset = offset
      offset = Math.min(buf.length, prevOffset + consumedBytes)
      writeOffset(offset)
      return result
    }
  }
}

/** 测试/脚本辅助：往日志追加一条合并记录 */
export function appendDaemonMergeLog(userDataDir: string, entry: DaemonMergeEntry): void {
  const file = getDaemonMergeLogPath(userDataDir)
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  appendFileSync(file, JSON.stringify(entry) + '\n', 'utf-8')
}

/** 测试辅助：日志文件大小 */
export function getDaemonMergeLogSize(userDataDir: string): number {
  try {
    return statSync(getDaemonMergeLogPath(userDataDir)).size
  } catch {
    return 0
  }
}
