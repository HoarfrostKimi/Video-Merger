import { describe, it, expect } from 'vitest'
import { mergeScanGroups, type ScanGroup } from '../src/main/scanUtils'

/**
 * 双输入目录扫描结果合并合同。
 * 回归背景：/api/merge/batch 合并后的重扫只扫了 inputFolder，
 * 丢失 inputFolder2 的分组；四处重复实现统一为 mergeScanGroups。
 */

function group(key: string, overrides: Partial<ScanGroup> = {}): ScanGroup {
  return {
    key,
    folderName: `2026-12-01 10:40 ${key}`,
    folderPath: 'D:/rec',
    fileCount: 1,
    totalSize: 100,
    files: [{ name: `${key}.flv`, path: `D:/rec/${key}.flv`, size: 100, modifiedAt: '2026-12-01T02:40:16.000Z' }],
    date: '2026-12-01',
    title: key,
    lastTimestamp: 1000,
    startTimestamp: 1000,
    ...overrides
  }
}

describe('mergeScanGroups', () => {
  it('空输入 → 空结果', () => {
    expect(mergeScanGroups([])).toEqual([])
    expect(mergeScanGroups([[], []])).toEqual([])
  })

  it('不同 key 原样保留（两个目录各自的场次都在）', () => {
    const r = mergeScanGroups([[group('A')], [group('B')]])
    expect(r.map((g) => g.key).sort()).toEqual(['A', 'B'])
  })

  it('同 key 合并：计数/大小累加、files 拼接、时间区间取并集', () => {
    const a = group('A', { fileCount: 2, totalSize: 200, startTimestamp: 1000, lastTimestamp: 2000 })
    const b = group('A', {
      fileCount: 3,
      totalSize: 300,
      startTimestamp: 500,
      lastTimestamp: 4000,
      files: [{ name: 'A_PART001.flv', path: 'D:/rec2/A_PART001.flv', size: 300, modifiedAt: 'x' }]
    })
    const r = mergeScanGroups([[a], [b]])
    expect(r).toHaveLength(1)
    expect(r[0].fileCount).toBe(5)
    expect(r[0].totalSize).toBe(500)
    expect(r[0].files).toHaveLength(2)
    expect(r[0].startTimestamp).toBe(500)
    expect(r[0].lastTimestamp).toBe(4000)
  })

  it('不污染入参（缓存返回的分组被合并时不得原地膨胀）', () => {
    const a = group('A')
    const b = group('A')
    const r = mergeScanGroups([[a], [b]])
    expect(a.files).toHaveLength(1)
    expect(a.fileCount).toBe(1)
    expect(r[0].files).toHaveLength(2)
    // 结果与入参不共享 files 数组
    r[0].files.push({ name: 'x', path: 'x', size: 0, modifiedAt: 'x' })
    expect(a.files).toHaveLength(1)
  })

  it('三份列表同 key 也能正确累加', () => {
    const r = mergeScanGroups([[group('A')], [group('A')], [group('A')]])
    expect(r[0].fileCount).toBe(3)
    expect(r[0].files).toHaveLength(3)
  })
})