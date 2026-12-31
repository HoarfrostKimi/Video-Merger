// monitorDanmaku.ts - 监控室实时弹幕纯逻辑：显隐本地偏好、文本规范化、滚动时长、空闲轨道选择与抖音房间订阅筛选
// 不依赖 React / DOM（仅可选读取 localStorage），可在 node / vitest 直接跑。
import type { RecordingRoom } from './recordingApi'

export const DANMAKU_VISIBLE_KEY = 'vm-rec-monitor-danmaku-visible'

/** 顶部弹幕专用区固定两条轨道，避免遮挡监控画面。 */
export const DANMAKU_LANE_COUNT = 2
export const DANMAKU_MAX_LENGTH = 60
export const DANMAKU_MAX_ACTIVE = 6
export const DANMAKU_MAX_QUEUE = 40
/** 收到真实弹幕后每隔该间隔放出一条，避免高频直播间弹幕挤满轨道。 */
export const DANMAKU_DRAIN_INTERVAL_MS = 450

/** 单条弹幕滚动时长（毫秒）：按文本长度线性增加，夹在 8s~16s，保证从右向左匀速飘过。 */
export function danmakuDurationMs(text: string): number {
  const len = Array.from(normalizeDanmakuText(text)).length
  return Math.min(16000, Math.max(8000, 8000 + len * 220))
}

/** 可注入的最小存储接口（浏览器 localStorage 与测试 fake storage 都满足）。 */
export interface DanmakuStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 正在飘的弹幕轨道占用信息（用于判断轨道是否仍被前一条弹幕占据）。 */
export interface ActiveDanmaku {
  lane: number
  startedAt: number
  durationMs: number
}

export interface DanmakuTarget {
  roomId: string
  channelId: string
  liveId?: string
}

function resolveStorage(injected?: DanmakuStorageLike): DanmakuStorageLike | null {
  if (injected) return injected
  if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  return null
}

/** 弹幕文本规范化：合并空白、去首尾空白、限制最大长度。 */
export function normalizeDanmakuText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/\s+/g, ' ').trim().slice(0, DANMAKU_MAX_LENGTH)
}

/** 读取弹幕显示开关；未设置时默认显示。 */
export function loadDanmakuVisible(storage?: DanmakuStorageLike): boolean {
  const s = resolveStorage(storage)
  if (!s) return true
  try {
    return s.getItem(DANMAKU_VISIBLE_KEY) !== '0'
  } catch {
    return true
  }
}

/** 保存弹幕显示开关。 */
export function saveDanmakuVisible(visible: boolean, storage?: DanmakuStorageLike): void {
  const s = resolveStorage(storage)
  if (!s) return
  try {
    s.setItem(DANMAKU_VISIBLE_KEY, visible ? '1' : '0')
  } catch {
    /* 存储不可用时忽略 */
  }
}

/** 判断直播间是否来自抖音（后端 providerId 为 DouYin，平台展示名为「抖音」）。 */
export function isDouyinRoom(
  room: { providerId?: string; platform?: string } | null | undefined,
): boolean {
  if (!room) return false
  const provider = typeof room.providerId === 'string' ? room.providerId.toLowerCase() : ''
  const platform = typeof room.platform === 'string' ? room.platform.toLowerCase() : ''
  return provider === 'douyin' || platform === 'douyin' || platform.includes('抖音')
}

type DanmakuRoomLike = Partial<
  Pick<RecordingRoom, 'id' | 'living' | 'providerId' | 'platform' | 'channelId' | 'liveId'>
>

/**
 * 从房间列表挑出需要订阅真实弹幕的直播间：
 * 只在直播中、平台为抖音、频道标识非空；携带 biliLive-tools 的 liveId 供主进程免二次解析；按 roomId 去重。
 */
export function collectDanmakuTargets(rooms: DanmakuRoomLike[]): DanmakuTarget[] {
  const out: DanmakuTarget[] = []
  const seen = new Set<string>()
  for (const room of Array.isArray(rooms) ? rooms : []) {
    if (!room || !room.living || !room.id || seen.has(room.id)) continue
    if (!isDouyinRoom(room)) continue
    const channelId = typeof room.channelId === 'string' ? room.channelId.trim() : ''
    if (!channelId || channelId.length > 100) continue
    seen.add(room.id)
    const liveIdRaw = typeof room.liveId === 'string' ? room.liveId.trim() : ''
    const target: DanmakuTarget = /^\d{6,25}$/.test(liveIdRaw)
      ? { roomId: room.id, channelId, liveId: liveIdRaw }
      : { roomId: room.id, channelId }
    out.push(target)
  }
  return out
}

/**
 * 轨道是否仍被占用：同一轨道已有弹幕且还没飘出足够距离（进度 < 45%）时不再发射，
 * 避免两条弹幕在同一行叠在一起。
 */
export function isDanmakuLaneBusy(active: ActiveDanmaku[], lane: number, now: number): boolean {
  return active.some((item) => {
    if (item.lane !== lane) return false
    const elapsed = now - item.startedAt
    if (elapsed < 0) return true
    return elapsed < item.durationMs * 0.45
  })
}

/** 选择一条空闲轨道；全部占用时返回 null（本拍跳过，等下个间隔再试）。 */
export function pickDanmakuLane(
  active: ActiveDanmaku[],
  now: number,
  laneCount: number = DANMAKU_LANE_COUNT,
): number | null {
  for (let lane = 0; lane < laneCount; lane += 1) {
    if (!isDanmakuLaneBusy(active, lane, now)) return lane
  }
  return null
}
