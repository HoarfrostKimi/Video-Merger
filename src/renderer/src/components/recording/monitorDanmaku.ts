// monitorDanmaku.ts - 监控室飘弹幕纯逻辑：默认弹幕、本地存储读写、文本规范化、滚动时长与空闲轨道选择
// 不依赖 React / DOM（仅可选读取 localStorage），可在 node / vitest 直接跑。

export const DANMAKU_VISIBLE_KEY = 'vm-rec-monitor-danmaku-visible'
export const DANMAKU_MESSAGES_KEY = 'vm-rec-monitor-danmaku-messages-v1'

/** 顶部弹幕专用区固定两条轨道，避免遮挡监控画面。 */
export const DANMAKU_LANE_COUNT = 2
export const DANMAKU_EMIT_INTERVAL_MS = 2600
export const DANMAKU_MAX_MESSAGES = 40
export const DANMAKU_MAX_LENGTH = 30

/** 单条弹幕滚动时长（毫秒）：按文本长度线性增加，夹在 8s~16s，保证从右向左匀速飘过。 */
export function danmakuDurationMs(text: string): number {
  const len = Array.from(normalizeDanmakuText(text)).length
  return Math.min(16000, Math.max(8000, 8000 + len * 220))
}

/** 默认弹幕池：首次打开监控室时就能看到飘弹幕效果。 */
export function defaultDanmakuMessages(): string[] {
  return ['欢迎来到监控室', '多画面同步监播中', '点右上角「管理」可调整布局与跨度']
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
    const raw = s.getItem(DANMAKU_VISIBLE_KEY)
    return raw !== '0'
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

/** 读取本地弹幕池；缺失/损坏/为空时回退默认弹幕。 */
export function loadDanmakuMessages(storage?: DanmakuStorageLike): string[] {
  const s = resolveStorage(storage)
  if (!s) return defaultDanmakuMessages()
  try {
    const raw = s.getItem(DANMAKU_MESSAGES_KEY)
    if (!raw) return defaultDanmakuMessages()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return defaultDanmakuMessages()
    const list: string[] = []
    for (const item of parsed) {
      const text = normalizeDanmakuText(item)
      if (text) list.push(text)
    }
    const trimmed = list.slice(-DANMAKU_MAX_MESSAGES)
    return trimmed.length > 0 ? trimmed : defaultDanmakuMessages()
  } catch {
    return defaultDanmakuMessages()
  }
}

/** 保存弹幕池（规范化、去空、截断到最近 40 条）。 */
export function saveDanmakuMessages(messages: string[], storage?: DanmakuStorageLike): void {
  const s = resolveStorage(storage)
  if (!s) return
  const normalized: string[] = []
  for (const item of messages) {
    const text = normalizeDanmakuText(item)
    if (text) normalized.push(text)
  }
  try {
    s.setItem(DANMAKU_MESSAGES_KEY, JSON.stringify(normalized.slice(-DANMAKU_MAX_MESSAGES)))
  } catch {
    /* 存储不可用时忽略 */
  }
}

/** 追加一条新弹幕到池尾，返回新数组；空文本不追加。 */
export function appendDanmakuMessage(messages: string[], raw: string): string[] {
  const text = normalizeDanmakuText(raw)
  if (!text) return messages
  return [...messages, text].slice(-DANMAKU_MAX_MESSAGES)
}

/**
 * 循环取下一条待飘弹幕：
 * - 池为空返回 null；
 * - 游标越界自动回绕；返回文本与下一次游标（调用方在成功发射后再提交游标）。
 */
export function pickNextDanmaku(messages: string[], cursor: number): { text: string; nextCursor: number } | null {
  if (messages.length === 0) return null
  const index = ((cursor % messages.length) + messages.length) % messages.length
  return { text: messages[index], nextCursor: (index + 1) % messages.length }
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
