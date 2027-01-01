// recordingApi.ts - 原生录播工作区访问内部录播服务的受控 IPC 封装与展示工具

export type RecordingApiMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

export interface RecordingRoom {
  id: string
  name: string
  owner?: string
  platform?: string
  providerId?: string
  channelId?: string
  /** 抖音直播间内部 id（录制引擎 liveInfo.liveId），用于订阅实时弹幕 */
  liveId?: string
  title?: string
  url?: string
  avatar?: string
  living?: boolean
  recording?: boolean
  autoCheck?: boolean
  state?: string
  remarks?: string
  liveStartMs?: number
  lastRecordMs?: number
  recordTime?: string
  recordSize?: string
  recordRate?: string
  recordRes?: string
  recordOk?: boolean | null
  recordOkLabel?: string
  recordFile?: string
  quality?: string
  /** 房间级覆写（rooms.json 中显式配置的字段；未配置则跟随全局） */
  overrides?: {
    quality?: string | number
    segment?: number | string
    recorderType?: string
  } | null
}

export interface RecordingOverview {
  rooms: { total: number; living: number; recording: number; monitoring: number }
  disk?: { free?: number; total?: number; ok?: boolean }
  engineError?: string
}

export interface RecordingVideoFile {
  name: string
  size: number
  mtimeMs?: number
  part?: number | null
  startMs?: number
}

export interface RecordingVideo {
  id: string
  owner: string
  title: string
  kind: string
  platform?: string
  recording?: boolean
  fileCount: number
  files?: RecordingVideoFile[]
  totalSize: number
  durationSec?: number | null
  recordedSec?: number | null
  startMs?: number | null
  live?: { liveId?: string; danmaNum?: number } | null
}

export interface RecordingOwnerSummary {
  owner: string
  platform?: string
  sessions?: number
  size?: number
  recording?: boolean
  latest?: number | null
}

export interface RecordingVideoList {
  list: RecordingVideo[]
  owners: RecordingOwnerSummary[]
  stats?: { totalSize?: number; count?: number; todaySize?: number } | unknown
  total: number
  offset: number
  limit: number
}

export interface RecordingConfig {
  port: number
  recordRoots: string[]
  mergedDir: string
  ffmpeg: string
  hlsLimit?: number
}

export interface RecordingHlsSession {
  key: string
  label?: string
  alive?: boolean
  kind?: string
  startedAt?: number
}

export interface RecordingPlayResult {
  mode?: string
  url: string
  ready?: boolean
  direct?: boolean
  size?: number
  job?: { status?: string; error?: string; progress?: { percent?: number; etaSec?: number } | null }
}

/** 分段秒开清单：逐段请求 /media/raw/:id?file=N（Range），无需整场转封装 */
export interface RecordingSegment {
  index: number
  name: string
  url: string
  container: 'flv' | 'mpegts' | 'mp4' | 'mkv' | string
  size: number
  startMs?: number | null
  durationSec?: number | null
}

export interface RecordingSegmentPlaylist {
  mode: 'segments'
  id: string
  totalSec: number | null
  durationKnown: boolean
  segments: RecordingSegment[]
}

export interface RecordingCacheInfo {
  cacheDir: string
  settings: {
    mp4MaxBytes: number
    remuxConcurrency: number
    hlsMaxSessions: number
    hlsSegmentSeconds: number
    hlsListSize: number
  }
  usage: {
    mp4: { bytes: number; count: number }
    thumbs: { bytes: number; count: number }
    hls: { bytes: number; count: number }
    totalBytes: number
  }
}

export interface RecordingRoomResolveItem {
  input: string
  ok: boolean
  info?: { owner?: string; channelId?: string; avatar?: string; providerId?: string }
  exists?: boolean
  error?: string
}

export interface RecordingAddResult {
  input: string
  ok: boolean
  owner?: string
  error?: string
  exists?: boolean
}

declare global {
  interface RecordingApiResult {
    ok: boolean
    status: number
    data?: unknown
    error?: string
  }
}

export class RecordingRequestError extends Error {
  status: number
  constructor(message: string, status = 0) {
    super(message)
    this.name = 'RecordingRequestError'
    this.status = status
  }
}

/** 调用受控 IPC 代理；CSP 下渲染层不直接 fetch 录播 API，只有视频流走 <video>/hls.js。 */
export async function recRequest<T = unknown>(
  path: string,
  options: { method?: RecordingApiMethod; body?: unknown } = {}
): Promise<T> {
  const res = await window.api.requestRecordingApi({
    method: options.method || 'GET',
    path,
    body: options.body,
  })
  if (!res || !res.ok) {
    throw new RecordingRequestError(res?.error || `录播服务请求失败（${res?.status ?? '无响应'}）`, res?.status || 0)
  }
  return res.data as T
}

export function resolveMediaUrl(base: string, relative: string): string {
  if (!relative) return ''
  if (/^https?:\/\//i.test(relative)) return relative
  const cleanBase = base.replace(/\/+$/, '')
  const cleanPath = relative.startsWith('/') ? relative : `/${relative}`
  return `${cleanBase}${cleanPath}`
}

export function formatBytes(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`
}

export function formatDuration(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—'
  const s = Math.floor(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return `${h} 小时 ${String(m).padStart(2, '0')} 分`
  if (m > 0) return `${m} 分 ${String(sec).padStart(2, '0')} 秒`
  return `${sec} 秒`
}

export function formatDateTime(ms?: number | null, withYear = false): string {
  if (!ms) return '—'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return withYear ? `${d.getFullYear()}-${mm}-${dd} ${hh}:${mi}` : `${mm}-${dd} ${hh}:${mi}`
}

export function formatRelative(ms?: number | null): string {
  if (!ms) return ''
  const diff = Date.now() - ms
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

export const PLATFORM_NAMES: Record<string, string> = {
  DouYin: '抖音',
  DouYu: '斗鱼',
  HuYa: '虎牙',
  Bilibili: '哔哩哔哩',
  XHS: '小红书',
}

export const PROVIDER_URLS: Record<string, (id: string) => string> = {
  DouYin: (id) => `https://live.douyin.com/${id}`,
  Bilibili: (id) => `https://live.bilibili.com/${id}`,
  HuYa: (id) => `https://www.huya.com/${id}`,
  DouYu: (id) => `https://www.douyu.com/${id}`,
}

export const PROVIDER_OPTIONS = [
  { value: 'DouYin', label: '抖音' },
  { value: 'Bilibili', label: '哔哩哔哩' },
  { value: 'HuYa', label: '虎牙' },
  { value: 'DouYu', label: '斗鱼' },
]

/** 从整段分享文案提取链接，或把房间号/自定义号按平台拼成 URL；自动跳过日期、版本碎片。 */
export function parseQuickAddInputs(raw: string, platform: string): string[] {
  const out: string[] = []
  const seenInput = new Set<string>()
  const add = (value: string): void => {
    const s = String(value || '').trim().replace(/[).,;!?]+$/, '')
    if (!s) return
    const key = s.toLowerCase()
    if (seenInput.has(key)) return
    seenInput.add(key)
    out.push(s)
  }
  const urlRe = /(?:https?:\/\/[^\s，。；、"'<>]+|(?:[A-Za-z0-9-]+\.)+(?:com|cn|tv|net)\/[^\s，。；、"'<>]+)/gi
  for (const line of String(raw || '').split(/\r?\n/)) {
    const urls = line.match(urlRe) || []
    if (urls.length) {
      urls.forEach(add)
      continue
    }
    for (const token of line.split(/\s+/)) {
      if (/^[A-Za-z0-9_.-]+$/.test(token) && !/^\d{1,4}[-.]\d{1,2}([-.]\d{1,2})?$/.test(token)) add(token)
    }
  }
  const normalized: string[] = []
  const seenUrl = new Set<string>()
  for (const item of out) {
    let url: string
    if (/^[A-Za-z0-9_.-]+$/.test(item)) {
      url = (PROVIDER_URLS[platform] || PROVIDER_URLS.DouYin)(item)
    } else if (!/^https?:\/\//i.test(item) && item.includes('.')) {
      url = `https://${item}`
    } else {
      url = item
    }
    const key = url.toLowerCase()
    if (seenUrl.has(key)) continue
    seenUrl.add(key)
    normalized.push(url)
  }
  return normalized
}

export function formatApiError(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = String((error as { message?: string }).message || '').trim()
    if (msg) return msg
  }
  return fallback
}

/** 录制引擎实时指标（字段对照 recorder-engine/src/engine.js getMetrics()） */
export interface RecordingEngineMetrics {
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
  historyEpoch?: string
}
