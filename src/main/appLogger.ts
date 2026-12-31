// appLogger.ts - 主进程统一运行日志：console 镜像落盘到 userData/logs/app-YYYY-MM-DD.log（脱敏、按天/按大小轮转、过期清理）
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { formatDateKey, redactDiagnosticText } from './diagnosticsStore'

export type AppLogLevel = 'debug' | 'info' | 'warn' | 'error'

const LEVEL_WEIGHT: Record<AppLogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 }
/** 日志文件名：app-YYYY-MM-DD.log（当日第 2 个起带 .1、.2 序号） */
export const APP_LOG_FILE_RE = /^app-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/

export interface AppLoggerOptions {
  /** 日志目录（一般为 userData/logs） */
  dir: string
  /** 最低写入级别，默认 info（debug 不落盘） */
  level?: AppLogLevel
  /** 保留天数（含今天），默认 7 */
  retentionDays?: number
  /** 单个文件大小上限，超过后开始 .1、.2 新文件，默认 5MB */
  maxFileBytes?: number
  /** 单条消息最大字符数，默认 4000 */
  maxMessageChars?: number
  /** 可注入的时间源（测试用） */
  now?: () => Date
  /** 缓冲冲刷间隔（毫秒），默认 120ms */
  flushDelayMs?: number
}

export interface AppLogger {
  dir: string
  log(level: AppLogLevel, scope: string, ...args: unknown[]): void
  flush(): void
  close(): void
}

/** 把 console 式参数列表转为单行文本（Error 保留堆栈，对象尽量 JSON 化） */
export function formatLogArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`
      if (typeof a === 'string') return a
      if (a === null || a === undefined) return String(a)
      if (typeof a === 'object') {
        try {
          return JSON.stringify(a)
        } catch {
          return String(a)
        }
      }
      return String(a)
    })
    .join(' ')
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 单行日志：YYYY-MM-DD HH:mm:ss.SSS [LEVEL] [scope] message */
export function formatAppLogLine(time: Date, level: AppLogLevel, scope: string, message: string): string {
  const date = formatDateKey(time)
  const clock = `${pad2(time.getHours())}:${pad2(time.getMinutes())}:${pad2(time.getSeconds())}.${String(time.getMilliseconds()).padStart(3, '0')}`
  return `${date} ${clock} [${level.toUpperCase()}] [${scope}] ${message}`
}

/** 选出当天应写入的文件：第一个未满 maxFileBytes 的 app-YYYY-MM-DD[.n].log */
export function resolveLogFile(dir: string, dayKey: string, maxFileBytes: number): string {
  const limit = Math.max(1, maxFileBytes)
  for (let idx = 0; idx < 10000; idx++) {
    const name = idx === 0 ? `app-${dayKey}.log` : `app-${dayKey}.${idx}.log`
    const full = join(dir, name)
    try {
      if (statSync(full).size < limit) return full
    } catch {
      return full
    }
  }
  return join(dir, `app-${dayKey}.log`)
}

/** 删除早于保留窗口的历史日志，返回被删文件名 */
export function pruneOldLogs(dir: string, today: Date, retentionDays: number): string[] {
  const keep = Math.max(1, Math.floor(retentionDays))
  const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (keep - 1))
  const cutoffKey = formatDateKey(cutoff)
  const removed: string[] = []
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return removed
  }
  for (const name of names) {
    const m = APP_LOG_FILE_RE.exec(name)
    if (!m) continue
    if (m[1] < cutoffKey) {
      try {
        unlinkSync(join(dir, name))
        removed.push(name)
      } catch {
        /* 文件被占用或已删除时忽略 */
      }
    }
  }
  return removed
}

let activeLogger: AppLogger | null = null

/** 供非 console 路径（如录播子进程输出）追加日志；未安装 logger 时为空操作 */
export function appendAppLog(level: AppLogLevel, scope: string, ...args: unknown[]): void {
  activeLogger?.log(level, scope, ...args)
}

/** 把缓冲中的日志立即写盘（退出前调用） */
export function flushAppLogs(): void {
  activeLogger?.flush()
}

/**
 * 创建并安装主进程日志器：写盘走内存队列 + 定时批量 flush，写失败只回退到 stderr 一次，不影响业务。
 * 注意：不会自动拦截 console，需要终端镜像时再调用 installConsoleBridge。
 */
export function installMainLogger(options: AppLoggerOptions): AppLogger {
  const dir = options.dir
  const threshold = LEVEL_WEIGHT[options.level || 'info']
  const retentionDays = options.retentionDays ?? 7
  const maxFileBytes = options.maxFileBytes ?? 5 * 1024 * 1024
  const maxMessageChars = options.maxMessageChars ?? 4000
  const now = options.now ?? (() => new Date())
  const flushDelayMs = options.flushDelayMs ?? 120

  let queue: string[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false
  let ioFailed = false
  let lastPruneKey = ''
  let dirReady = false

  const ensureDir = (): void => {
    if (dirReady) return
    mkdirSync(dir, { recursive: true })
    dirReady = true
  }

  try {
    ensureDir()
    lastPruneKey = formatDateKey(now())
    pruneOldLogs(dir, now(), retentionDays)
  } catch {
    ioFailed = true
  }

  const flush = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (!queue.length) return
    const chunk = queue.join('')
    queue = []
    if (ioFailed) return
    try {
      ensureDir()
      const t = now()
      const dayKey = formatDateKey(t)
      if (dayKey !== lastPruneKey) {
        lastPruneKey = dayKey
        pruneOldLogs(dir, t, retentionDays)
      }
      appendFileSync(resolveLogFile(dir, dayKey, maxFileBytes), chunk, 'utf-8')
    } catch (e) {
      ioFailed = true
      try {
        process.stderr.write(`[appLogger] 日志写盘失败，本次运行不再写文件：${String((e as Error)?.message || e)}\n`)
      } catch {
        /* ignore */
      }
    }
  }

  const log = (level: AppLogLevel, scope: string, ...args: unknown[]): void => {
    if (closed) return
    if (LEVEL_WEIGHT[level] < threshold) return
    const t = now()
    const raw = redactDiagnosticText(formatLogArgs(args))
    const clipped = raw.length > maxMessageChars ? `${raw.slice(0, maxMessageChars)}…(截断)` : raw
    const message = clipped.replace(/\r?\n/g, '\n    ')
    queue.push(formatAppLogLine(t, level, scope, message) + '\n')
    // 队列上限：极端刷屏时丢掉最旧的一半，避免内存无限增长
    if (queue.length > 2000) queue = queue.slice(-1000)
    if (!timer) {
      timer = setTimeout(flush, flushDelayMs)
      if (typeof timer.unref === 'function') timer.unref()
    }
  }

  const logger: AppLogger = {
    dir,
    log,
    flush,
    close: () => {
      flush()
      closed = true
      if (activeLogger === logger) activeLogger = null
    },
  }
  activeLogger = logger
  return logger
}

export type LoggerConsole = Pick<Console, 'log' | 'info' | 'warn' | 'error' | 'debug'>

/** 把 console 输出镜像进日志器（终端输出仍保留），返回恢复函数 */
export function installConsoleBridge(logger: AppLogger, target: LoggerConsole = console): () => void {
  const methods: Array<keyof LoggerConsole> = ['log', 'info', 'warn', 'error', 'debug']
  const levelOf: Record<keyof LoggerConsole, AppLogLevel> = {
    log: 'info',
    info: 'info',
    warn: 'warn',
    error: 'error',
    debug: 'debug',
  }
  const originals = {} as Record<keyof LoggerConsole, (...args: unknown[]) => void>
  for (const method of methods) {
    const original = target[method]
    originals[method] = original
    target[method] = (...args: unknown[]) => {
      try {
        logger.log(levelOf[method], 'main', ...args)
      } catch {
        /* 日志镜像失败不能影响终端输出 */
      }
      return original.apply(target, args)
    }
  }
  return () => {
    for (const method of methods) {
      target[method] = originals[method]
    }
  }
}
