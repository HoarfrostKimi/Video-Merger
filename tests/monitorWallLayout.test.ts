import { describe, it, expect } from 'vitest'
import {
  MONITOR_WALL_STORAGE_KEY,
  addRoomToMonitorWall,
  loadMonitorWallState,
  migrateLegacyState,
  normalizeWallState,
  placeItems,
  saveMonitorWallState,
  type StorageLike,
  type WallLayout,
  type WallItem,
} from '../src/renderer/src/components/recording/monitorWallLayout'

/** 可注入的内存 fake storage，模拟 localStorage 接口。 */
function fakeStorage(): StorageLike {
  const map: Record<string, string> = Object.create(null)
  return {
    getItem: (key) => (Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null),
    setItem: (key, value) => {
      map[key] = value
    },
  }
}

function makeItems(pairs: Array<[string, number, number]>): WallItem[] {
  return pairs.map(([roomId, colSpan, rowSpan]) => ({ roomId, colSpan, rowSpan }))
}

/** 校验已落位格子无重叠、无越界。 */
function assertNoOverlap(result: ReturnType<typeof placeItems>, layout: WallLayout): void {
  const grid: boolean[][] = []
  for (let r = 0; r < layout; r += 1) grid.push(new Array<boolean>(layout).fill(false))
  for (const p of result.placed) {
    expect(p.col).toBeGreaterThanOrEqual(0)
    expect(p.row).toBeGreaterThanOrEqual(0)
    expect(p.col + p.colSpan).toBeLessThanOrEqual(layout)
    expect(p.row + p.rowSpan).toBeLessThanOrEqual(layout)
    for (let r = p.row; r < p.row + p.rowSpan; r += 1) {
      for (let c = p.col; c < p.col + p.colSpan; c += 1) {
        expect(grid[r][c]).toBe(false)
        grid[r][c] = true
      }
    }
  }
}

describe('placeItems 自动排布（贪心 first-fit）', () => {
  it('3×3 九个 1×1 全部填满：9 placed / 0 unplaced，occupiedCells=9', () => {
    const items = makeItems([
      ['a', 1, 1], ['b', 1, 1], ['c', 1, 1],
      ['d', 1, 1], ['e', 1, 1], ['f', 1, 1],
      ['g', 1, 1], ['h', 1, 1], ['i', 1, 1],
    ])
    const res = placeItems(3, items)
    expect(res.placed).toHaveLength(9)
    expect(res.unplaced).toHaveLength(0)
    expect(res.occupiedCells).toBe(9)
    expect(res.totalCells).toBe(9)
    assertNoOverlap(res, 3)
  })

  it('1×2 横向房间：first-fit 行优先落位到 (0,0) 与 (1,0)', () => {
    const res = placeItems(3, makeItems([['a', 2, 1], ['b', 2, 1]]))
    expect(res.placed).toHaveLength(2)
    expect(res.placed[0]).toMatchObject({ col: 0, row: 0, colSpan: 2, rowSpan: 1 })
    // 第一行右侧放不下第二个 1×2，落到第二行最左
    expect(res.placed[1]).toMatchObject({ col: 0, row: 1, colSpan: 2, rowSpan: 1 })
    assertNoOverlap(res, 3)
  })

  it('1×3 占满一整行', () => {
    const res = placeItems(3, makeItems([['a', 3, 1]]))
    expect(res.placed[0]).toMatchObject({ col: 0, row: 0, colSpan: 3, rowSpan: 1 })
    expect(res.occupiedCells).toBe(3)
    assertNoOverlap(res, 3)
  })

  it('2×2 大方块：3×3 内第二个 2×2 必然与第一个重叠，进入 unplaced', () => {
    const res = placeItems(3, makeItems([['a', 2, 2], ['b', 2, 2], ['c', 2, 2]]))
    expect(res.placed).toHaveLength(1)
    expect(res.placed[0]).toMatchObject({ col: 0, row: 0, colSpan: 2, rowSpan: 2 })
    expect(res.unplaced).toHaveLength(2)
    expect(res.unplaced.map((u) => u.roomId)).toEqual(['b', 'c'])
    assertNoOverlap(res, 3)
  })

  it('容量不足时多余房间进入 unplaced，且不占用墙位', () => {
    const items = makeItems(Array.from({ length: 10 }, (_, i) => [`r${i}`, 1, 1] as [string, number, number]))
    const res = placeItems(3, items)
    expect(res.placed).toHaveLength(9)
    expect(res.unplaced).toHaveLength(1)
    expect(res.occupiedCells).toBe(9)
    assertNoOverlap(res, 3)
  })

  it.each([
    [2, 4],
    [3, 9],
    [4, 16],
  ] as Array<[WallLayout, number]>)('layout %i 总格子数 = %i', (layout, total) => {
    const res = placeItems(layout, [])
    expect(res.totalCells).toBe(total)
    expect(res.placed).toHaveLength(0)
    expect(res.occupiedCells).toBe(0)
  })

  it('混合跨度（1×1 / 1×2 / 2×1 / 2×2）在 4×4 下全部放下且无重叠无越界', () => {
    const items = makeItems([
      ['a', 2, 2],
      ['b', 2, 1],
      ['c', 1, 2],
      ['e', 2, 2],
    ])
    const res = placeItems(4, items)
    expect(res.unplaced).toHaveLength(0)
    expect(res.placed).toHaveLength(4)
    expect(res.occupiedCells).toBe(12)
    assertNoOverlap(res, 4)
  })
})

describe('normalizeWallState 脏数据兜底', () => {
  it('null / 非对象 → 默认 layout=3、items=[]', () => {
    expect(normalizeWallState(null)).toEqual({ layout: 3, items: [] })
    expect(normalizeWallState(undefined)).toEqual({ layout: 3, items: [] })
    expect(normalizeWallState('oops')).toEqual({ layout: 3, items: [] })
  })

  it('非法 layout 回退 3；空 roomId / 非对象项被过滤；roomId 去重（保留先出现的）', () => {
    const raw = {
      layout: 5,
      items: [
        { roomId: '  a  ', colSpan: 0, rowSpan: 99 },
        { roomId: 'a', colSpan: 2, rowSpan: 2 },
        { roomId: '' },
        { roomId: '   ' },
        { not: 'an-item' },
        null,
      ],
    }
    const norm = normalizeWallState(raw)
    expect(norm.layout).toBe(3)
    expect(norm.items).toHaveLength(1)
    expect(norm.items[0]).toEqual({ roomId: 'a', colSpan: 1, rowSpan: 3 })
  })

  it('跨度过小回退 1、过大夹到 layout；非数字跨度回退 1', () => {
    const norm = normalizeWallState({
      layout: 4,
      items: [
        { roomId: 'x', colSpan: NaN, rowSpan: -3 },
        { roomId: 'y', colSpan: 8, rowSpan: '2' },
      ],
    })
    expect(norm.items[0]).toEqual({ roomId: 'x', colSpan: 1, rowSpan: 1 })
    expect(norm.items[1]).toEqual({ roomId: 'y', colSpan: 4, rowSpan: 1 })
  })
})

describe('migrateLegacyState v1 → v2 迁移', () => {
  it('cells 中的 null 槽位跳过，非空房间按序保留为 1×1，不丢房间', () => {
    const v1 = {
      layout: 4,
      cells: ['r1', null, 'r2', null, null, 'r3', null, 'r4'],
    }
    const migrated = migrateLegacyState(v1)
    expect(migrated.layout).toBe(4)
    expect(migrated.items).toEqual([
      { roomId: 'r1', colSpan: 1, rowSpan: 1 },
      { roomId: 'r2', colSpan: 1, rowSpan: 1 },
      { roomId: 'r3', colSpan: 1, rowSpan: 1 },
      { roomId: 'r4', colSpan: 1, rowSpan: 1 },
    ])
  })

  it('无 cells / 非法输入 → 默认空状态', () => {
    expect(migrateLegacyState(null)).toEqual({ layout: 3, items: [] })
    expect(migrateLegacyState({ layout: 2 })).toEqual({ layout: 2, items: [] })
  })
})

describe('存储读写与 v1 回退迁移（注入 fake storage）', () => {
  it('v2 写入后可原样读回（归一化后）', () => {
    const storage = fakeStorage()
    saveMonitorWallState({ layout: 3, items: makeItems([['a', 2, 1]]) }, storage)
    const loaded = loadMonitorWallState(storage)
    expect(loaded.layout).toBe(3)
    expect(loaded.items).toEqual([{ roomId: 'a', colSpan: 2, rowSpan: 1 }])
  })

  it('v2 缺失时回退读 v1，迁移后顺手写回 v2', () => {
    const storage = fakeStorage()
    storage.setItem('vm-rec-monitor-wall-v1', JSON.stringify({ layout: 2, cells: ['old1', null, 'old2'] }))
    const loaded = loadMonitorWallState(storage)
    expect(loaded.layout).toBe(2)
    expect(loaded.items.map((i) => i.roomId)).toEqual(['old1', 'old2'])
    // 已写回 v2
    const v2Raw = storage.getItem(MONITOR_WALL_STORAGE_KEY)
    expect(v2Raw).not.toBeNull()
    expect(JSON.parse(String(v2Raw)).items).toHaveLength(2)
  })

  it('v2 损坏时回退 v1 迁移', () => {
    const storage = fakeStorage()
    storage.setItem(MONITOR_WALL_STORAGE_KEY, '{not-json')
    storage.setItem('vm-rec-monitor-wall-v1', JSON.stringify({ layout: 3, cells: ['r1', 'r2'] }))
    const loaded = loadMonitorWallState(storage)
    expect(loaded.items.map((i) => i.roomId)).toEqual(['r1', 'r2'])
  })

  it('无任何存储时返回默认空状态', () => {
    expect(loadMonitorWallState(fakeStorage())).toEqual({ layout: 3, items: [] })
  })
})

describe('addRoomToMonitorWall 加入监控室', () => {
  it('空墙加入成功：ok=true，slot 为 0 基占用顺序号', () => {
    const storage = fakeStorage()
    const first = addRoomToMonitorWall('room-a', storage)
    expect(first.ok).toBe(true)
    expect(first.slot).toBe(0)
    const second = addRoomToMonitorWall('room-b', storage)
    expect(second.ok).toBe(true)
    expect(second.slot).toBe(1)
    const loaded = loadMonitorWallState(storage)
    expect(loaded.items.map((i) => i.roomId)).toEqual(['room-a', 'room-b'])
  })

  it('已存在 → reason=exists，不重复写入', () => {
    const storage = fakeStorage()
    addRoomToMonitorWall('room-a', storage)
    const res = addRoomToMonitorWall('room-a', storage)
    expect(res.ok).toBe(false)
    expect(res.reason).toBe('exists')
    expect(loadMonitorWallState(storage).items).toHaveLength(1)
  })

  it('2×2 填满后再加入 → reason=full', () => {
    const storage = fakeStorage()
    saveMonitorWallState({ layout: 2, items: makeItems([['a', 1, 1], ['b', 1, 1], ['c', 1, 1], ['d', 1, 1]]) }, storage)
    const res = addRoomToMonitorWall('room-e', storage)
    expect(res.ok).toBe(false)
    expect(res.reason).toBe('full')
    expect(loadMonitorWallState(storage).items).toHaveLength(4)
  })

  it('容量计算：已占用格子 = 各房间跨度累计', () => {
    const storage = fakeStorage()
    saveMonitorWallState({ layout: 4, items: makeItems([['a', 2, 2], ['b', 3, 1]]) }, storage)
    const res = placeItems(4, loadMonitorWallState(storage).items)
    expect(res.occupiedCells).toBe(7)
    expect(res.totalCells).toBe(16)
  })
})
