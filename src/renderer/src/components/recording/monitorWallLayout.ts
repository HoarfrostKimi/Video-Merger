// monitorWallLayout.ts - 监播墙纯函数数据模型：基础网格（2/3/4）+ 每个已分配房间的 colSpan/rowSpan 跨度
// 不依赖 React / DOM / 浏览器 API，可在 node / vitest 直接跑；localStorage 读写封装带 typeof window 保护，
// 并提供可注入 storage 的重载以便测试。

export type WallLayout = 2 | 3 | 4

export interface WallItem {
  roomId: string
  colSpan: number
  rowSpan: number
}

export interface MonitorWallState {
  layout: WallLayout
  items: WallItem[]
}

/** 已落位的房间：在 WallItem 基础上带 0 基左上角坐标 (col, row)。 */
export interface PlacedItem extends WallItem {
  col: number
  row: number
}

export interface PlacementResult {
  placed: PlacedItem[]
  unplaced: WallItem[]
  occupiedCells: number
  totalCells: number
}

/** v2 存储 key；v1 旧 key 仅用于迁移读取。 */
export const MONITOR_WALL_STORAGE_KEY = 'vm-rec-monitor-wall-v2'
const LEGACY_STORAGE_KEY = 'vm-rec-monitor-wall-v1'

/** 可注入的最小存储接口（浏览器 localStorage 与测试 fake storage 都满足）。 */
export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

const LAYOUTS: WallLayout[] = [2, 3, 4]
const DEFAULT_LAYOUT: WallLayout = 3

function toLayout(value: unknown): WallLayout {
  return value === 2 || value === 4 ? value : DEFAULT_LAYOUT
}

/** 跨度兜底：非法/非有限数字回退 1；合法值夹到 [1, layout]。 */
function clampSpan(value: unknown, layout: WallLayout): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  const n = Math.floor(value)
  if (n < 1) return 1
  if (n > layout) return layout
  return n
}

/**
 * 脏数据兜底归一化：
 * - layout 只允许 2/3/4，否则回退默认 3；
 * - 过滤空 roomId / 非法项；roomId 去重（保留先出现的）；
 * - colSpan/rowSpan 夹到 [1, layout]，非法回退 1。
 */
export function normalizeWallState(raw: unknown): MonitorWallState {
  const layout = raw && typeof raw === 'object' ? toLayout((raw as Partial<MonitorWallState>).layout) : DEFAULT_LAYOUT
  const items: WallItem[] = []
  const seen: Record<string, boolean> = Object.create(null)

  if (raw && typeof raw === 'object' && Array.isArray((raw as Partial<MonitorWallState>).items)) {
    const rawItems = (raw as Partial<MonitorWallState>).items as unknown[]
    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== 'object') continue
      const candidate = rawItem as Partial<WallItem>
      const roomId = typeof candidate.roomId === 'string' ? candidate.roomId.trim() : ''
      if (!roomId || seen[roomId]) continue
      seen[roomId] = true
      items.push({
        roomId,
        colSpan: clampSpan(candidate.colSpan, layout),
        rowSpan: clampSpan(candidate.rowSpan, layout),
      })
    }
  }
  return { layout, items }
}

function fits(occupied: boolean[][], row: number, col: number, rowSpan: number, colSpan: number): boolean {
  for (let r = row; r < row + rowSpan; r += 1) {
    for (let c = col; c < col + colSpan; c += 1) {
      if (occupied[r][c]) return false
    }
  }
  return true
}

function markOccupied(occupied: boolean[][], row: number, col: number, rowSpan: number, colSpan: number): void {
  for (let r = row; r < row + rowSpan; r += 1) {
    for (let c = col; c < col + colSpan; c += 1) {
      occupied[r][c] = true
    }
  }
}

/**
 * 贪心 first-fit 排布：按 items 顺序，行优先从上到下、从左到右找第一个能完整容纳
 * colSpan × rowSpan、不与已占格重叠、不越界的位置；放不下的进入 unplaced。
 * 返回值保证：placed 之间无重叠、无越界；occupiedCells = 已放置跨度累计 colSpan*rowSpan。
 */
export function placeItems(layout: WallLayout, items: WallItem[]): PlacementResult {
  const totalCells = layout * layout
  const occupied: boolean[][] = []
  for (let r = 0; r < layout; r += 1) {
    occupied.push(new Array<boolean>(layout).fill(false))
  }
  const placed: PlacedItem[] = []
  const unplaced: WallItem[] = []

  for (const raw of items) {
    const colSpan = clampSpan(raw.colSpan, layout)
    const rowSpan = clampSpan(raw.rowSpan, layout)
    const candidate: WallItem = { roomId: raw.roomId, colSpan, rowSpan }
    let found: { col: number; row: number } | null = null

    outer: for (let row = 0; row <= layout - rowSpan; row += 1) {
      for (let col = 0; col <= layout - colSpan; col += 1) {
        if (fits(occupied, row, col, rowSpan, colSpan)) {
          found = { col, row }
          break outer
        }
      }
    }

    if (!found) {
      unplaced.push(candidate)
      continue
    }
    markOccupied(occupied, found.row, found.col, rowSpan, colSpan)
    placed.push({ ...candidate, col: found.col, row: found.row })
  }

  const occupiedCells = placed.reduce((sum, p) => sum + p.colSpan * p.rowSpan, 0)
  return { placed, unplaced, occupiedCells, totalCells }
}

/**
 * v1 旧模型迁移：`{ layout, cells: Array<string | null> }` → `{ layout, items: cells 中非空按序转 1×1 }`。
 * 不丢任何已分配房间；空槽 / 非法值直接跳过。
 */
export function migrateLegacyState(rawV1: unknown): MonitorWallState {
  const layout = rawV1 && typeof rawV1 === 'object' ? toLayout((rawV1 as Partial<MonitorWallState>).layout) : DEFAULT_LAYOUT
  const items: WallItem[] = []
  if (rawV1 && typeof rawV1 === 'object' && Array.isArray((rawV1 as { cells?: unknown[] }).cells)) {
    const cells = (rawV1 as { cells: unknown[] }).cells
    for (const cell of cells) {
      if (typeof cell === 'string' && cell.trim()) {
        items.push({ roomId: cell, colSpan: 1, rowSpan: 1 })
      }
    }
  }
  return { layout, items }
}

function resolveStorage(injected?: StorageLike): StorageLike | null {
  if (injected) return injected
  if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  return null
}

function readJson(storage: StorageLike | null, key: string): unknown {
  if (!storage) return null
  const raw = storage.getItem(key)
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function dispatchChanged(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('vm-rec-monitor-wall-changed'))
    } catch {
      /* 存储 / 事件环境不可用时忽略 */
    }
  }
}

/**
 * 读取 v2 状态；v2 缺失或损坏时回退读取 v1 并迁移（可顺手写回 v2）。
 * storage 可注入以便测试；不传则取 window.localStorage（无 window 环境返回默认状态）。
 */
export function loadMonitorWallState(storage?: StorageLike): MonitorWallState {
  const s = resolveStorage(storage)

  const v2 = readJson(s, MONITOR_WALL_STORAGE_KEY)
  if (v2 && typeof v2 === 'object') {
    return normalizeWallState(v2)
  }

  const v1 = readJson(s, LEGACY_STORAGE_KEY)
  if (v1 && typeof v1 === 'object') {
    const migrated = normalizeWallState(migrateLegacyState(v1))
    if (s) {
      try {
        s.setItem(MONITOR_WALL_STORAGE_KEY, JSON.stringify(migrated))
      } catch {
        /* 写入失败不影响本次读取 */
      }
    }
    return migrated
  }

  return { layout: DEFAULT_LAYOUT, items: [] }
}

/** 归一化后写入 v2；storage 可注入以便测试。 */
export function saveMonitorWallState(state: MonitorWallState, storage?: StorageLike): void {
  const s = resolveStorage(storage)
  if (!s) return
  const normalized = normalizeWallState(state)
  try {
    s.setItem(MONITOR_WALL_STORAGE_KEY, JSON.stringify(normalized))
  } catch {
    /* 存储不可用时忽略 */
  }
}

/**
 * 以 1×1 尝试把房间加入监控室：
 * - 已存在 → { ok: false, reason: 'exists' }；
 * - 容量放不下 → { ok: false, reason: 'full' }；
 * - 成功 → { ok: true, slot }，slot 为加入后在 items 数组中的 0 基占用顺序号（UI 展示时 +1）。
 * 写后派发 `vm-rec-monitor-wall-changed` 事件（无 window 环境跳过）。
 */
export function addRoomToMonitorWall(
  roomId: string,
  storage?: StorageLike,
): { ok: boolean; slot?: number; reason?: 'exists' | 'full' } {
  const trimmed = typeof roomId === 'string' ? roomId.trim() : ''
  if (!trimmed) return { ok: false, reason: 'full' }

  const state = loadMonitorWallState(storage)
  if (state.items.some((it) => it.roomId === trimmed)) {
    return { ok: false, reason: 'exists' }
  }

  const candidate: WallItem = { roomId: trimmed, colSpan: 1, rowSpan: 1 }
  const res = placeItems(state.layout, [...state.items, candidate])
  if (!res.placed.some((p) => p.roomId === trimmed)) {
    return { ok: false, reason: 'full' }
  }

  const next: MonitorWallState = { layout: state.layout, items: [...state.items, candidate] }
  saveMonitorWallState(next, storage)
  dispatchChanged()
  return { ok: true, slot: state.items.length }
}

export { LAYOUTS }
