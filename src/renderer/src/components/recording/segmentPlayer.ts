// segmentPlayer.ts - 分段秒开回放的章节时间轴、进度记忆与播放速率纯逻辑
import type { RecordingSegment } from './recordingApi'

export interface SegmentChapter {
  index: number
  startSec: number
  endSec: number
  durationSec: number
  name: string
}

export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const

const PROGRESS_KEY = 'vm-rec-vod-progress'
const PROGRESS_TTL_MS = 24 * 60 * 60 * 1000
const PROGRESS_MAX_ENTRIES = 60

interface ProgressEntry {
  sec: number
  totalSec: number
  at: number
}

function readProgressMap(): Record<string, ProgressEntry> {
  try {
    const raw = window.localStorage.getItem(PROGRESS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, ProgressEntry>
  } catch {
    return {}
  }
}

/** 读取上次观看进度；24 小时内且未接近结尾才恢复，避免“每次点开都从头”或“看完秒跳尾”。 */
export function readVodProgress(key: string): number {
  if (!key) return 0
  const entry = readProgressMap()[key]
  if (!entry || !Number.isFinite(entry.sec) || entry.sec <= 0) return 0
  if (Date.now() - (entry.at || 0) > PROGRESS_TTL_MS) return 0
  if (entry.totalSec > 0 && entry.sec / entry.totalSec > 0.95) return 0
  return entry.sec
}

export function saveVodProgress(key: string, sec: number, totalSec: number): void {
  if (!key || !Number.isFinite(sec) || sec <= 0) return
  try {
    const map = readProgressMap()
    map[key] = { sec: Math.round(sec), totalSec: Math.round(totalSec || 0), at: Date.now() }
    const keys = Object.keys(map)
    if (keys.length > PROGRESS_MAX_ENTRIES) {
      keys
        .sort((a, b) => (map[a]?.at || 0) - (map[b]?.at || 0))
        .slice(0, keys.length - PROGRESS_MAX_ENTRIES)
        .forEach((k) => { delete map[k] })
    }
    window.localStorage.setItem(PROGRESS_KEY, JSON.stringify(map))
  } catch {
    /* 隐私模式或配额不足不影响播放 */
  }
}

export function clearVodProgress(key: string): void {
  if (!key) return
  try {
    const map = readProgressMap()
    if (key in map) {
      delete map[key]
      window.localStorage.setItem(PROGRESS_KEY, JSON.stringify(map))
    }
  } catch {
    /* ignore */
  }
}

/**
 * 构建按段累计时间轴：优先用每段真实时长；缺失的段按已知段的平均码率由文件体积估算，
 * 播放时再由 <video> 实际 duration 校正，保证进度条与章节点击始终可用。
 */
export function buildChapters(segments: RecordingSegment[]): SegmentChapter[] {
  if (!segments || !segments.length) return []
  const known = segments.filter((s) => Number.isFinite(s.durationSec) && (s.durationSec || 0) > 0)
  const knownBytes = known.reduce((sum, s) => sum + (s.size || 0), 0)
  const knownSec = known.reduce((sum, s) => sum + (s.durationSec || 0), 0)
  const bytesPerSec = knownSec > 0 && knownBytes > 0 ? knownBytes / knownSec : 0
  let cursor = 0
  return segments.map((seg, index) => {
    const durationSec = Number.isFinite(seg.durationSec) && (seg.durationSec || 0) > 0
      ? Number(seg.durationSec)
      : bytesPerSec > 0 && seg.size > 0
        ? Math.max(1, Math.round((seg.size / bytesPerSec) * 10) / 10)
        : 60
    const chapter: SegmentChapter = {
      index,
      startSec: cursor,
      endSec: cursor + durationSec,
      durationSec,
      name: seg.name,
    }
    cursor += durationSec
    return chapter
  })
}

/** 把整场绝对秒映射到「第几段 + 段内偏移」 */
export function locateTime(chapters: SegmentChapter[], timeSec: number): { index: number; offsetSec: number } {
  if (!chapters.length) return { index: 0, offsetSec: 0 }
  const t = Math.max(0, Number.isFinite(timeSec) ? timeSec : 0)
  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i]
    if (t < ch.endSec || i === chapters.length - 1) {
      return { index: i, offsetSec: Math.max(0, Math.min(ch.durationSec - 0.1, t - ch.startSec)) }
    }
  }
  return { index: 0, offsetSec: 0 }
}

export function absoluteTime(chapters: SegmentChapter[], index: number, offsetSec: number): number {
  const ch = chapters[index]
  if (!ch) return 0
  return ch.startSec + Math.max(0, offsetSec)
}

export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00'
  const s = Math.floor(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(sec).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}
