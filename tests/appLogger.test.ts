import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendAppLog,
  flushAppLogs,
  formatAppLogLine,
  formatLogArgs,
  installConsoleBridge,
  installMainLogger,
  pruneOldLogs,
  resolveLogFile,
  type LoggerConsole,
} from '../src/main/appLogger'

const temps: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vm-applog-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function readAllLogs(dir: string): string {
  return readdirSync(dir)
    .filter((n) => /^app-\d{4}-\d{2}-\d{2}(?:\.\d+)?\.log$/.test(n))
    .sort()
    .map((n) => readFileSync(join(dir, n), 'utf-8'))
    .join('')
}

describe('appLogger：格式化与脱敏', () => {
  it('formatAppLogLine 输出 "日期 时间.毫秒 [级别] [scope] 消息"', () => {
    const t = new Date(2026, 11, 31, 9, 5, 7, 42)
    expect(formatAppLogLine(t, 'warn', 'main', 'hello')).toBe('2026-12-31 09:05:07.042 [WARN] [main] hello')
  })

  it('formatLogArgs 把字符串/数字/对象拼成一行，Error 保留堆栈，循环引用不抛错', () => {
    expect(formatLogArgs(['a', 1, { x: 1 }])).toBe('a 1 {"x":1}')
    expect(formatLogArgs([new Error('boom')])).toContain('Error: boom')
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(formatLogArgs([cyclic])).toBe('[object Object]')
  })

  it('log 写入前脱敏（password/token 等），多行消息缩进，debug 被默认级别过滤', () => {
    const dir = tempDir()
    const logger = installMainLogger({ dir, flushDelayMs: 5 })
    try {
      logger.log('debug', 'test', 'debug-line-should-drop')
      logger.log('info', 'test', 'hello', { a: 1 })
      logger.log('warn', 'test', 'password=secret123 token: abcdef')
      logger.log('error', 'test', 'line1\nline2')
      logger.flush()
      const text = readAllLogs(dir)
      expect(text).toContain('[INFO] [test] hello {"a":1}')
      expect(text).not.toContain('debug-line-should-drop')
      expect(text).toContain('password=***')
      expect(text).not.toContain('secret123')
      expect(text).toContain('\n    line2')
    } finally {
      logger.close()
    }
  })
})

describe('appLogger：按大小轮转与过期清理', () => {
  it('单文件超过 maxFileBytes 后切换到 .1.log 序号文件', () => {
    const dir = tempDir()
    const logger = installMainLogger({ dir, maxFileBytes: 120, flushDelayMs: 5 })
    try {
      for (let i = 0; i < 6; i++) {
        logger.log('info', 'rot', `line-${i}-` + 'x'.repeat(40))
        logger.flush()
      }
      const files = readdirSync(dir).filter((n) => /^app-/.test(n))
      expect(files.length).toBeGreaterThan(1)
      expect(files.some((n) => /^app-\d{4}-\d{2}-\d{2}\.1\.log$/.test(n))).toBe(true)
    } finally {
      logger.close()
    }
  })

  it('resolveLogFile 跳过已满文件，选第一个未满序号', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'app-2026-12-31.log'), 'x'.repeat(200))
    const next = resolveLogFile(dir, '2026-12-31', 100)
    expect(next.endsWith('app-2026-12-31.1.log')).toBe(true)
  })

  it('pruneOldLogs 只删保留窗口外的 app- 日志，保留今日范围与无关文件', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'app-2026-01-01.log'), 'old')
    writeFileSync(join(dir, 'app-2026-12-24.log'), 'edge-old')
    writeFileSync(join(dir, 'app-2026-12-25.log'), 'keep')
    writeFileSync(join(dir, 'app-2026-12-25.1.log'), 'keep-1')
    writeFileSync(join(dir, 'other.log'), 'other')
    const removed = pruneOldLogs(dir, new Date(2026, 11, 31), 7)
    expect(removed.sort()).toEqual(['app-2026-01-01.log', 'app-2026-12-24.log'])
    expect(existsSync(join(dir, 'app-2026-12-25.log'))).toBe(true)
    expect(existsSync(join(dir, 'app-2026-12-25.1.log'))).toBe(true)
    expect(existsSync(join(dir, 'other.log'))).toBe(true)
  })
})

describe('appLogger：console 桥接与全局追加', () => {
  it('installConsoleBridge 镜像到日志器并保留原终端输出，恢复后不再镜像', () => {
    const dir = tempDir()
    const logger = installMainLogger({ dir, flushDelayMs: 5 })
    const seen: string[] = []
    const fake = {
      log: (...a: unknown[]) => seen.push('L:' + a.join(' ')),
      info: (...a: unknown[]) => seen.push('I:' + a.join(' ')),
      warn: (...a: unknown[]) => seen.push('W:' + a.join(' ')),
      error: (...a: unknown[]) => seen.push('E:' + a.join(' ')),
      debug: (...a: unknown[]) => seen.push('D:' + a.join(' ')),
    } as unknown as LoggerConsole
    try {
      const restore = installConsoleBridge(logger, fake)
      fake.log('hello', 1)
      fake.warn('careful')
      restore()
      fake.error('after-restore')
      logger.flush()
      const text = readAllLogs(dir)
      expect(text).toContain('[INFO] [main] hello 1')
      expect(text).toContain('[WARN] [main] careful')
      expect(text).not.toContain('after-restore')
      expect(seen).toEqual(['L:hello 1', 'W:careful', 'E:after-restore'])
    } finally {
      logger.close()
    }
  })

  it('appendAppLog / flushAppLogs 走当前安装的日志器；关闭后为空操作', () => {
    const dir = tempDir()
    const logger = installMainLogger({ dir, flushDelayMs: 5 })
    appendAppLog('info', 'recording-console', 'child line')
    flushAppLogs()
    expect(readAllLogs(dir)).toContain('[INFO] [recording-console] child line')
    logger.close()
    expect(() => {
      appendAppLog('info', 'recording-console', 'after close')
      flushAppLogs()
    }).not.toThrow()
    expect(readAllLogs(dir)).not.toContain('after close')
  })

  it('日志目录不可写时不抛错、不影响调用方', () => {
    const dir = tempDir()
    const occupied = join(dir, 'occupied')
    writeFileSync(occupied, 'not a directory')
    const logger = installMainLogger({ dir: occupied, flushDelayMs: 5 })
    expect(() => {
      logger.log('error', 't', 'x')
      logger.flush()
      logger.close()
    }).not.toThrow()
  })
})
