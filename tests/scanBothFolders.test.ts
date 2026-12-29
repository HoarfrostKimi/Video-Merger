import { describe, it, expect } from 'vitest'
import { mergeScanGroups, type ScanGroup } from '../src/main/scanUtils'

/**
 * 双输入目录扫描结果合并合同：同 key 合并、按规范化文件路径去重、不污染入参。
 */
function group(key: string, files?: Array<{ name: string; path: string; size: number; modifiedAt: string }>, overrides: Partial<ScanGroup> = {}): ScanGroup {
  const f = files || [{ name: `${key}.flv`, path: `D:/rec/${key}.flv`, size: 100, modifiedAt: '2026-12-01T02:40:16.000Z' }]
  return {
    key,
    folderName: `2026-12-01 10:40 ${key}`,
    folderPath: 'D:/rec',
    fileCount: f.length,
    totalSize: f.reduce((s, x) => s + x.size, 0),
    files: f,
    date: '2026-12-01',
    title: key,
    lastTimestamp: 1000,
    startTimestamp: 1000,
    ...overrides
  }
}

describe('mergeScanGroups', () => {
  it('空输入 → 空结果；不同 key 原样保留', () => {
    expect(mergeScanGroups([])).toEqual([])
    expect(mergeScanGroups([[], []])).toEqual([])
    const r = mergeScanGroups([[group('A')], [group('B')]])
    expect(r.map((g) => g.key).sort()).toEqual(['A', 'B'])
  })

  it('同 key 不同文件合并：计数/大小以文件数组计算、时间取并集', () => {
    const a = group('A', [
      { name: 'A1.flv', path: 'D:/rec/A1.flv', size: 100, modifiedAt: 'x' },
      { name: 'A2.flv', path: 'D:/rec/A2.flv', size: 100, modifiedAt: 'x' }
    ], { startTimestamp: 1000, lastTimestamp: 2000 })
    const b = group('A', [
      { name: 'B1.flv', path: 'D:/rec2/B1.flv', size: 200, modifiedAt: 'x' },
      { name: 'B2.flv', path: 'D:/rec2/B2.flv', size: 100, modifiedAt: 'x' },
      { name: 'B3.flv', path: 'D:/rec2/B3.flv', size: 200, modifiedAt: 'x' }
    ], { startTimestamp: 500, lastTimestamp: 4000 })
    const r = mergeScanGroups([[a], [b]])
    expect(r).toHaveLength(1)
    expect(r[0].fileCount).toBe(5)
    expect(r[0].totalSize).toBe(700)
    expect(r[0].files).toHaveLength(5)
    expect(r[0].startTimestamp).toBe(500)
    expect(r[0].lastTimestamp).toBe(4000)
  })

  it('重叠/大小写不同目录重复扫到同一文件时只计一次（修文件翻倍）', () => {
    const a = group('A', [{ name: 'a.flv', path: 'D:/rec/A.flv', size: 100, modifiedAt: 'x' }])
    const b = group('A', [{ name: 'a.flv', path: 'd:\\rec\\a.flv', size: 100, modifiedAt: 'x' }])
    const r = mergeScanGroups([[a], [b]])
    expect(r[0].files).toHaveLength(1)
    expect(r[0].fileCount).toBe(1)
    expect(r[0].totalSize).toBe(100)
  })

  it('不污染入参（不原地修改入参数组）', () => {
    const a = group('A', [{ name: 'A1.flv', path: 'D:/rec/A1.flv', size: 100, modifiedAt: 'x' }])
    const b = group('A', [{ name: 'A2.flv', path: 'D:/rec/A2.flv', size: 100, modifiedAt: 'x' }])
    const r = mergeScanGroups([[a], [b]])
    expect(a.files).toHaveLength(1)
    expect(a.fileCount).toBe(1)
    expect(r[0].files).toHaveLength(2)
    r[0].files.push({ name: 'x', path: 'x', size: 0, modifiedAt: 'x' })
    expect(a.files).toHaveLength(1)
  })
})
