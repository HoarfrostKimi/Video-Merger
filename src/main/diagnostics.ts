// diagnostics.ts - 一键导出脱敏诊断包（配置敏感字段掩码 + 版本信息 + CDP 日志尾部 + 最近失败截图）
import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { zipSync } from 'fflate'

const SENSITIVE_KEY_RE = /password|passwd|token|secret|passkey|cookie|credential/i
const MAX_LOG_CHARS = 160000 // 日志保留尾部约 160k 字符（只留最后 N 条，防日志过大撑爆 zip）
const MAX_SHOTS = 5
const MAX_SHOT_BYTES = 12 * 1024 * 1024

/** 递归脱敏配置：任何键名含 password/token/secret/cookie/passkey 的值一律替换为 '***' */
export function sanitizeConfigForDiagnostics(config: unknown): Record<string, unknown> {
  const mask = (val: unknown, depth: number): unknown => {
    if (depth > 12) return '[深度超限已省略]'
    if (Array.isArray(val)) {
      const arr = val.slice(-100).map((v) => mask(v, depth + 1))
      return val.length > 100 ? [...arr, `[...仅保留最近 100 项，原共 ${val.length} 项]`] : arr
    }
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (SENSITIVE_KEY_RE.test(k) && v !== undefined && v !== null && v !== '') out[k] = '***'
        else out[k] = mask(v, depth + 1)
      }
      return out
    }
    return val
  }
  const cleaned = mask(config && typeof config === 'object' ? config : {}, 0)
  return (cleaned && typeof cleaned === 'object' ? cleaned : {}) as Record<string, unknown>
}

export interface DiagnosticsBuildInput {
  userDataDir: string
  config: unknown
  buildInfo: Record<string, unknown>
  status: Record<string, unknown>
  now?: Date
}

export function buildDiagnosticsZip(input: DiagnosticsBuildInput): {
  data: Uint8Array
  includedScreenshots: number
  logChars: number
} {
  const now = input.now || new Date()
  const enc = new TextEncoder()
  const entries: Record<string, Uint8Array> = {}

  const summary = {
    exportedAt: now.toISOString(),
    buildInfo: input.buildInfo,
    status: input.status,
    platform: `${process.platform} ${process.arch}`,
    electronVersion: process.versions.electron || 'unknown',
    chromeVersion: process.versions.chrome || 'unknown',
    nodeVersion: process.versions.node,
    note: 'config.sanitized.json 已将密码/令牌类字段全部替换为 ***；本文件仅供本地排障使用。',
  }
  entries['summary.json'] = enc.encode(JSON.stringify(summary, null, 2))
  entries['config.sanitized.json'] = enc.encode(JSON.stringify(sanitizeConfigForDiagnostics(input.config), null, 2))

  // 1. CDP 投稿日志尾部
  let logChars = 0
  const logPath = join(input.userDataDir, 'bili-cdp.log')
  if (existsSync(logPath)) {
    const full = readFileSync(logPath, 'utf-8')
    const tail = full.length > MAX_LOG_CHARS ? '...[早期日志已截断，仅保留末尾]...\n' + full.slice(-MAX_LOG_CHARS) : full
    logChars = tail.length
    entries['logs/bili-cdp.log'] = enc.encode(tail)
  }

  // 2. 最近每日故障报告 Markdown（最多 7 份，供 AI 直接阅读）
  const dailyDir = join(input.userDataDir, 'diagnostics', 'daily')
  if (existsSync(dailyDir)) {
    const reports = readdirSync(dailyDir)
      .filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n))
      .sort()
      .slice(-7)
    for (const name of reports) {
      try {
        const text = readFileSync(join(dailyDir, name), 'utf-8')
        entries[`maintenance/${name}`] = enc.encode(text)
      } catch { /* 单个文件读不了跳过 */ }
    }
  }

  // 3. 最近失败截图（按 mtime 倒序取最多 5 张，总量不超 12MB）
  const shotDir = join(input.userDataDir, 'bili-cdp-logs')
  let includedScreenshots = 0
  let shotBytes = 0
  if (existsSync(shotDir)) {
    const shots = readdirSync(shotDir)
      .filter((n) => /\.(jpe?g|png)$/i.test(n))
      .map((name) => ({ name, path: join(shotDir, name), mtime: statSync(join(shotDir, name)).mtimeMs, size: statSync(join(shotDir, name)).size }))
      .sort((a, b) => b.mtime - a.mtime)

    for (const s of shots) {
      if (includedScreenshots >= MAX_SHOTS) break
      if (shotBytes + s.size > MAX_SHOT_BYTES) continue
      try {
        entries[`screenshots/${s.name}`] = new Uint8Array(readFileSync(s.path))
        includedScreenshots++
        shotBytes += s.size
      } catch { /* 单个文件读不了跳过 */ }
    }
  }

  return {
    data: zipSync(entries, { level: 6 }),
    includedScreenshots,
    logChars,
  }
}
