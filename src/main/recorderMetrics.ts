// recorderMetrics.ts - 读取内置录制引擎的 /metrics 并格式化为故障报告小节（纯 Node，不依赖 Electron）
// 引擎常驻进程在 <userData>/recorder/daemon.json 写 { port, token, ... }；
// GET http://127.0.0.1:<port>/metrics 需要 Authorization: <token> 头。
// 本模块只读白名单标量字段（对照 recorder-engine/src/engine.js getMetrics()），
// 任何异常（文件缺失 / 非法 JSON / 网络 / 超时 / 非 200）都静默返回 null，绝不向调用方抛出。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 录制引擎 /metrics 白名单快照（字段名以 engine.js getMetrics() 为准，仅保留标量） */
export interface RecorderMetricsSnapshot {
  ok?: boolean
  engine?: string
  version?: string
  pid?: number
  uptimeMs?: number
  rssMB?: number
  heapUsedMB?: number
  eventLoopDelayP99Ms?: number
  rooms?: number
  recording?: number
  backoffRooms?: number
  historyRevision?: number
  /** 引擎进程代次（字符串：`${epochBase}:${generation}`，重启即变化），用于诊断引擎是否发生过重启/历史重置 */
  historyEpoch?: string
  [key: string]: unknown
}

/** 最近窗口（默认 24h）趋势摘要，结构与 metricsHistory.MetricsTrendSummary 兼容（缺失字段不输出） */
export interface RecorderMetricsTrend {
  samples?: number
  peakRssMB?: number | null
  peakHeapUsedMB?: number | null
  peakEventLoopP99Ms?: number | null
  maxRecording?: number | null
  peakBackoffRooms?: number | null
}

export interface FetchRecorderMetricsOptions {
  /** 请求超时（毫秒），默认 1200ms，避免拖慢「复制报告给 AI」 */
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 1200
const MAX_STRING_CHARS = 80
const METRICS_PATH = '/metrics'

// 白名单：字段名对照 recorder-engine/src/engine.js getMetrics()
const BOOLEAN_FIELDS = ['ok'] as const
const NUMERIC_FIELDS = [
  'pid',
  'uptimeMs',
  'rssMB',
  'heapUsedMB',
  'eventLoopDelayP99Ms',
  'rooms',
  'recording',
  'backoffRooms',
  'historyRevision',
] as const
// historyEpoch 在引擎侧是字符串（`${epochBase}:${generation}`），必须按字符串白名单处理，否则会被整体丢弃
const STRING_FIELDS = ['engine', 'version', 'historyEpoch'] as const

interface RecorderDaemonEndpoint {
  port: number
  token: string
}

/** 去掉控制字符（连续空白折叠为单个空格）并限长；仅用于 engine / version / historyEpoch 这类引擎自报的标量文本 */
function sanitizeScalarString(value: string): string {
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    const isControl = code < 0x20 || code === 0x7f
    if (isControl) {
      if (!out.endsWith(' ')) out += ' '
    } else {
      out += ch
    }
    if (out.length >= MAX_STRING_CHARS) break
  }
  return out.trim()
}

function toText(value: unknown): string {
  return typeof value === 'string' ? sanitizeScalarString(value) : ''
}

function toNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 只保留白名单标量字段，忽略其余内容（避免把 /metrics 的意外字段透传进报告）；一个都识别不到时返回 null */
export function pickRecorderMetrics(raw: unknown): RecorderMetricsSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const src = raw as Record<string, unknown>
  const out: RecorderMetricsSnapshot = {}
  let picked = 0
  for (const key of BOOLEAN_FIELDS) {
    const v = src[key]
    if (typeof v === 'boolean') {
      out[key] = v
      picked++
    }
  }
  for (const key of NUMERIC_FIELDS) {
    const v = src[key]
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[key] = v
      picked++
    }
  }
  for (const key of STRING_FIELDS) {
    const v = src[key]
    if (typeof v === 'string' && v.trim()) {
      out[key] = sanitizeScalarString(v)
      picked++
    }
  }
  return picked > 0 ? out : null
}

/** 读取 daemon.json 取 port / token；文件缺失、损坏、端口或 token 无效时返回 null */
function readDaemonEndpoint(userDataDir: string): RecorderDaemonEndpoint | null {
  try {
    const file = join(userDataDir, 'recorder', 'daemon.json')
    if (!existsSync(file)) return null
    const raw = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const port = Number(raw.port)
    if (!Number.isInteger(port) || port <= 0 || port >= 65536) return null
    const token = typeof raw.token === 'string' ? raw.token.trim() : ''
    if (!token) return null
    return { port, token }
  } catch {
    return null
  }
}

/**
 * 请求录制引擎 /metrics 并返回白名单快照。
 * 引擎未运行 / 未授权 / 超时 / 返回异常一律返回 null，不抛异常。
 */
export async function fetchRecorderMetrics(
  userDataDir: string,
  opts: FetchRecorderMetricsOptions = {}
): Promise<RecorderMetricsSnapshot | null> {
  const endpoint = readDaemonEndpoint(userDataDir)
  if (!endpoint) return null
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_TIMEOUT_MS
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()
  try {
    const res = await fetch(`http://127.0.0.1:${endpoint.port}${METRICS_PATH}`, {
      method: 'GET',
      headers: { Authorization: endpoint.token, Accept: 'application/json' },
      signal: ctrl.signal,
    })
    if (res.status !== 200) return null
    const data: unknown = await res.json()
    return pickRecorderMetrics(data)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export const RECORDER_METRICS_HEADING = '## 录制引擎指标'

const RECORDER_METRICS_EMPTY_LINE = '- 录制引擎：未运行或暂时无法连接（生成报告时未能获取 /metrics 指标）'

function formatMegabytes(value: number): string {
  return `${value.toFixed(1)} MB`
}

function formatUptime(uptimeMs: number): string {
  const safe = Math.max(0, uptimeMs)
  const totalSec = Math.floor(safe / 1000)
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  const parts: string[] = []
  if (h > 0) parts.push(`${h} 小时`)
  if (h > 0 || m > 0) parts.push(`${m} 分`)
  parts.push(`${s} 秒`)
  const minutes = safe / 60000
  const mins = minutes >= 100 ? minutes.toFixed(0) : minutes.toFixed(1)
  return `${parts.join(' ')}（共 ${mins} 分钟）`
}

/**
 * 把引擎指标格式化成 Markdown 行（含 `## 录制引擎指标` 标题，行尾带空行，便于直接拼进报告）。
 * - metrics === undefined：调用方未提供指标（如写盘路径），返回空数组，报告保持原有段落不变；
 * - metrics === null 或没有任何可识别字段：输出明确的状态行，便于排查「引擎没起」；
 * - 只读取白名单字段，未知字段一律忽略；
 * - trend：最近 24 小时趋势摘要（见 metricsHistory.ts）。仅当 samples > 0 时追加一行摘要，
 *   缺失的峰值字段跳过对应片段；未传或 samples=0 时不输出该行（与旧报告兼容）。
 */
export function formatRecorderMetricsSection(
  metrics: Record<string, unknown> | null | undefined,
  trend?: RecorderMetricsTrend | null
): string[] {
  if (metrics === undefined) return []
  const body: string[] = []
  const snap = metrics && typeof metrics === 'object' && !Array.isArray(metrics) ? metrics : null
  if (snap) {
    if (snap.ok === false) body.push('- 状态：引擎自报异常（ok=false）')

    const engine = toText(snap.engine)
    const version = toText(snap.version)
    const pid = toNumber(snap.pid)
    if (engine || version || pid !== null) {
      const idParts: string[] = []
      if (engine) idParts.push(engine)
      if (version) idParts.push(`v${version.replace(/^v/i, '')}`)
      if (pid !== null) idParts.push(`pid ${Math.round(pid)}`)
      body.push(`- 引擎：${idParts.join(' · ')}`)
    }

    const uptimeMs = toNumber(snap.uptimeMs)
    if (uptimeMs !== null) body.push(`- 运行时长：${formatUptime(uptimeMs)}`)

    const memParts: string[] = []
    const rssMB = toNumber(snap.rssMB)
    const heapUsedMB = toNumber(snap.heapUsedMB)
    if (rssMB !== null) memParts.push(`RSS ${formatMegabytes(rssMB)}`)
    if (heapUsedMB !== null) memParts.push(`Heap 已用 ${formatMegabytes(heapUsedMB)}`)
    if (memParts.length > 0) body.push(`- 内存：${memParts.join(' / ')}`)

    const p99 = toNumber(snap.eventLoopDelayP99Ms)
    if (p99 !== null) body.push(`- 事件循环延迟 p99：${p99.toFixed(1)} ms`)

    const rooms = toNumber(snap.rooms)
    const recording = toNumber(snap.recording)
    const backoffRooms = toNumber(snap.backoffRooms)
    if (rooms !== null || recording !== null || backoffRooms !== null) {
      const parts: string[] = []
      if (rooms !== null) parts.push(`共 ${Math.round(rooms)} 个`)
      if (recording !== null) parts.push(`录制中 ${Math.round(recording)} 个`)
      if (backoffRooms !== null) parts.push(`退避中 ${Math.round(backoffRooms)} 个`)
      body.push(`- 房间：${parts.join(' · ')}`)
    }

    const revision = toNumber(snap.historyRevision)
    const epoch = toText(snap.historyEpoch)
    if (revision !== null || epoch) {
      const parts: string[] = []
      if (revision !== null) parts.push(`revision ${Math.round(revision)}`)
      if (epoch) parts.push(`epoch ${epoch}`)
      body.push(`- 历史版本：${parts.join(' / ')}`)
    }
  }
  if (body.length === 0) body.push(RECORDER_METRICS_EMPTY_LINE)
  const trendLine = formatTrendLine(trend)
  if (trendLine) body.push(trendLine)
  return [RECORDER_METRICS_HEADING, '', ...body, '']
}

/** 最近 24 小时趋势摘要行；trend 非对象、samples<=0 或所有峰值字段缺失时返回 null */
function formatTrendLine(trend: RecorderMetricsTrend | null | undefined): string | null {
  if (!trend || typeof trend !== 'object' || Array.isArray(trend)) return null
  const samples = toNumber(trend.samples)
  if (samples === null || samples <= 0) return null
  const parts: string[] = []
  const peakRssMB = toNumber(trend.peakRssMB)
  if (peakRssMB !== null) parts.push(`峰值 RSS ${formatMegabytes(peakRssMB)}`)
  const peakP99 = toNumber(trend.peakEventLoopP99Ms)
  if (peakP99 !== null) parts.push(`峰值事件循环延迟 ${peakP99.toFixed(1)} ms`)
  const maxRecording = toNumber(trend.maxRecording)
  if (maxRecording !== null) parts.push(`最高同时录制 ${Math.round(maxRecording)} 路`)
  if (parts.length === 0) return null
  return `- 最近 24 小时（${Math.round(samples)} 个采样）：${parts.join(' · ')}`
}
