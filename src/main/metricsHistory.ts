// metricsHistory.ts - 录制引擎指标的长期趋势采样（本机 JSONL 历史，纯 Node，不依赖 Electron）
// 主进程每 60s 采样一次引擎 /metrics，追加一行到 <userData>/recorder/metrics-history.jsonl；
// 每日故障报告读取最近 24h 摘要（样本数 / 峰值内存 / 峰值事件循环延迟 / 最高同时录制路数）。
// 所有读写在内部吞掉异常：文件缺失返回空摘要、写入失败返回 false，绝不向业务调用方抛出。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 单条趋势采样（白名单数值字段；缺失的字段直接缺省，不写 null） */
export interface MetricsSample {
  ts: number
  rssMB?: number
  heapUsedMB?: number
  eventLoopDelayP99Ms?: number
  rooms?: number
  recording?: number
  backoffRooms?: number
}

/** 最近窗口内的趋势摘要（无样本时 samples=0，其余为 null） */
export interface MetricsTrendSummary {
  samples: number
  peakRssMB: number | null
  peakHeapUsedMB: number | null
  peakEventLoopP99Ms: number | null
  maxRecording: number | null
  peakBackoffRooms: number | null
}

export interface MetricsHistoryReadOptions {
  /** 回看窗口（毫秒），默认 24 小时 */
  windowMs?: number
  /** 当前时间（毫秒），默认 Date.now()（便于测试注入） */
  now?: number
}

export interface MetricsHistoryAppendOptions {
  /** 触发裁剪的行数阈值，默认 METRICS_HISTORY_MAX_LINES（5000） */
  maxLines?: number
  /** 触发裁剪的文件字节阈值，默认 METRICS_HISTORY_MAX_BYTES（1.5MB） */
  maxBytes?: number
  /** 裁剪时保留最近多长时间内的样本，默认 METRICS_HISTORY_KEEP_MS（3 天） */
  keepMs?: number
  /** 裁剪后最多保留多少行（取最新的），默认 METRICS_HISTORY_MAX_AFTER_PRUNE（4000） */
  maxAfterPrune?: number
}

/** 采样白名单字段（顺序与 JSONL 行内字段顺序一致） */
export const METRICS_SAMPLE_FIELDS = [
  'rssMB',
  'heapUsedMB',
  'eventLoopDelayP99Ms',
  'rooms',
  'recording',
  'backoffRooms',
] as const

export const DEFAULT_METRICS_WINDOW_MS = 24 * 60 * 60 * 1000
export const METRICS_HISTORY_MAX_LINES = 5000
export const METRICS_HISTORY_MAX_BYTES = 1.5 * 1024 * 1024
export const METRICS_HISTORY_KEEP_MS = 3 * 24 * 60 * 60 * 1000
export const METRICS_HISTORY_MAX_AFTER_PRUNE = 4000
/** 默认阈值下文件小于该字节数时跳过逐行统计（5000 行 JSONL 必然大于该值），避免每分钟都读整个文件 */
const PRUNE_MIN_CHECK_BYTES = 64 * 1024

/** 本机趋势历史文件路径：<userData>/recorder/metrics-history.jsonl */
export function getMetricsHistoryPath(userDataDir: string): string {
  return join(userDataDir, 'recorder', 'metrics-history.jsonl')
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function positiveOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function emptySummary(): MetricsTrendSummary {
  return {
    samples: 0,
    peakRssMB: null,
    peakHeapUsedMB: null,
    peakEventLoopP99Ms: null,
    maxRecording: null,
    peakBackoffRooms: null,
  }
}

/** 从一行 JSONL 解析出合法样本；坏行 / 非对象 / ts 非法返回 null，非有限数值字段被丢弃 */
function parseSampleLine(line: string): MetricsSample | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const src = parsed as Record<string, unknown>
  const ts = toFiniteNumber(src.ts)
  if (ts === null) return null
  const sample: MetricsSample = { ts }
  for (const key of METRICS_SAMPLE_FIELDS) {
    const v = toFiniteNumber(src[key])
    if (v !== null) sample[key] = v
  }
  return sample
}

/**
 * 从引擎指标里抽取白名单数值并追加一行 JSONL。
 * - metrics 非对象，或没有任何有限数字字段时不写文件并返回 false；
 * - 目录不存在会自动创建；写盘失败返回 false，不抛异常；
 * - 追加后若文件超过行数/大小阈值，会精简为最近 3 天（最多 4000 行）并 tmp+rename 原子重写，裁剪失败不影响追加结果。
 */
export function appendMetricsSample(
  filePath: string,
  metrics: Record<string, unknown> | null | undefined,
  now: number = Date.now(),
  opts: MetricsHistoryAppendOptions = {}
): boolean {
  try {
    if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return false
    const safeNow = toFiniteNumber(now)
    const ts = safeNow !== null && safeNow > 0 ? Math.round(safeNow) : Date.now()
    const sample: MetricsSample = { ts }
    let picked = 0
    for (const key of METRICS_SAMPLE_FIELDS) {
      const v = toFiniteNumber((metrics as Record<string, unknown>)[key])
      if (v !== null) {
        sample[key] = round2(v)
        picked++
      }
    }
    if (picked === 0) return false
    mkdirSync(dirname(filePath), { recursive: true })
    appendFileSync(filePath, `${JSON.stringify(sample)}\n`, 'utf-8')
    try {
      pruneIfNeeded(filePath, ts, opts)
    } catch {
      // 裁剪失败不影响本次追加
    }
    return true
  } catch {
    return false
  }
}

function pruneIfNeeded(filePath: string, now: number, opts: MetricsHistoryAppendOptions): void {
  if (!existsSync(filePath)) return
  const explicitLineLimit = typeof opts.maxLines === 'number' && Number.isFinite(opts.maxLines) && opts.maxLines > 0
  const maxLines = explicitLineLimit ? Math.floor(opts.maxLines as number) : METRICS_HISTORY_MAX_LINES
  const maxBytes = positiveOr(opts.maxBytes, METRICS_HISTORY_MAX_BYTES)
  const keepMs = positiveOr(opts.keepMs, METRICS_HISTORY_KEEP_MS)
  const maxAfterPrune = Math.floor(positiveOr(opts.maxAfterPrune, METRICS_HISTORY_MAX_AFTER_PRUNE))

  const size = statSync(filePath).size
  // 默认阈值下先看大小：小文件不可能超过 5000 行，跳过整文件读取；显式注入 maxLines 时直接检查
  if (!explicitLineLimit && size <= Math.min(PRUNE_MIN_CHECK_BYTES, maxBytes)) return
  const raw = readFileSync(filePath, 'utf-8')
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (lines.length <= maxLines && size <= maxBytes) return

  const cutoff = now - keepMs
  const kept: string[] = []
  for (const line of lines) {
    const sample = parseSampleLine(line)
    if (sample && sample.ts >= cutoff) kept.push(JSON.stringify(sample))
  }
  const finalLines = kept.length > maxAfterPrune ? kept.slice(-maxAfterPrune) : kept
  const tmp = `${filePath}.${process.pid}.tmp`
  writeFileSync(tmp, finalLines.length > 0 ? `${finalLines.join('\n')}\n` : '', 'utf-8')
  renameSync(tmp, filePath)
}

/**
 * 读取趋势样本：逐行容错解析（坏行跳过），只保留 ts >= now - windowMs 的样本，按 ts 升序返回。
 * 文件不存在 / 不可读返回空数组，不抛异常。
 */
export function readMetricsSamples(
  filePath: string,
  opts: MetricsHistoryReadOptions = {}
): MetricsSample[] {
  const now = toFiniteNumber(opts.now) ?? Date.now()
  const windowMs = positiveOr(opts.windowMs, DEFAULT_METRICS_WINDOW_MS)
  const cutoff = now - windowMs
  try {
    if (!existsSync(filePath)) return []
    const raw = readFileSync(filePath, 'utf-8')
    if (!raw) return []
    const out: Array<{ sample: MetricsSample; index: number }> = []
    const lines = raw.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const sample = parseSampleLine(lines[i])
      if (!sample) continue
      if (sample.ts < cutoff) continue
      out.push({ sample, index: i })
    }
    // 优先按 ts 升序；时间相同的按文件原始顺序（稳定）
    out.sort((a, b) => (a.sample.ts === b.sample.ts ? a.index - b.index : a.sample.ts - b.sample.ts))
    return out.map((item) => item.sample)
  } catch {
    return []
  }
}

/** 汇总最近窗口（默认 24h）内的趋势：样本数与各项峰值；无样本时 samples=0、其余为 null */
export function summarizeMetricsHistory(
  filePath: string,
  opts: MetricsHistoryReadOptions = {}
): MetricsTrendSummary {
  const samples = readMetricsSamples(filePath, opts)
  if (samples.length === 0) return emptySummary()
  let peakRssMB: number | null = null
  let peakHeapUsedMB: number | null = null
  let peakEventLoopP99Ms: number | null = null
  let maxRecording: number | null = null
  let peakBackoffRooms: number | null = null
  for (const s of samples) {
    if (s.rssMB !== undefined && (peakRssMB === null || s.rssMB > peakRssMB)) peakRssMB = s.rssMB
    if (s.heapUsedMB !== undefined && (peakHeapUsedMB === null || s.heapUsedMB > peakHeapUsedMB)) peakHeapUsedMB = s.heapUsedMB
    if (s.eventLoopDelayP99Ms !== undefined && (peakEventLoopP99Ms === null || s.eventLoopDelayP99Ms > peakEventLoopP99Ms)) {
      peakEventLoopP99Ms = s.eventLoopDelayP99Ms
    }
    if (s.recording !== undefined && (maxRecording === null || s.recording > maxRecording)) maxRecording = s.recording
    if (s.backoffRooms !== undefined && (peakBackoffRooms === null || s.backoffRooms > peakBackoffRooms)) {
      peakBackoffRooms = s.backoffRooms
    }
  }
  return {
    samples: samples.length,
    peakRssMB,
    peakHeapUsedMB,
    peakEventLoopP99Ms,
    maxRecording,
    peakBackoffRooms,
  }
}

/** 便捷入口：直接读 <userData>/recorder/metrics-history.jsonl 并返回最近窗口摘要（任何异常返回空摘要） */
export function readMetricsTrend(
  userDataDir: string,
  opts: MetricsHistoryReadOptions = {}
): MetricsTrendSummary {
  try {
    return summarizeMetricsHistory(getMetricsHistoryPath(userDataDir), opts)
  } catch {
    return emptySummary()
  }
}
