import { describe, it, expect, vi } from 'vitest'

// 单测不依赖 Electron 可执行文件（CI 下 npm ci --ignore-scripts 不下载 Electron 二进制）
vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP || '/tmp' }
}))

import { evaluateDiskReservation } from '../src/main/ffmpeg'
import { isFullMergeComplete, isGroupRecording } from '../src/main/scanUtils'
import { shouldTriggerAutoMerge } from '../src/main/autoMerge'

describe('并行磁盘预留计算', () => {
  it('扣除其他任务预留后不足则拒绝并给出缺口', () => {
    const r = evaluateDiskReservation(1000, 400, 700)
    expect(r.ok).toBe(false)
    expect(r.shortageBytes).toBe(100)
    expect(evaluateDiskReservation(1000, 400, 500).ok).toBe(true)
  })
})

describe('完整合并才记整场', () => {
  it('跳过或未用满全部分段时不允许记整场', () => {
    expect(isFullMergeComplete({ skippedFiles: [], usedFiles: ['a', 'b'] }, 2)).toBe(true)
    expect(isFullMergeComplete({ skippedFiles: ['c'], usedFiles: ['a'] }, 2)).toBe(false)
    expect(isFullMergeComplete({ skippedFiles: [], usedFiles: ['a'] }, 2)).toBe(false)
  })

  it('无 _PART 的最近写入文件同样判为录制中（真实共享实现）', () => {
    const now = Date.now()
    expect(isGroupRecording([{ name: 'main.flv', mtimeMs: now - 5000, modifiedAt: '' }], now)).toBe(true)
  })
})

describe('定时自动合并触发与漏跑补跑/忙碌重试', () => {
  it('到点前不触发；到点后未跑过今天则触发（含关机错过 03:00 后 08:00 启动补跑）', () => {
    const before = new Date(2026, 11, 29, 2, 59, 0)
    const after = new Date(2026, 11, 29, 8, 0, 0)
    expect(shouldTriggerAutoMerge(before, '03:00', undefined)).toBe(false)
    expect(shouldTriggerAutoMerge(after, '03:00', undefined)).toBe(true)
    // 今天已成功跑过 → 不再重复
    expect(shouldTriggerAutoMerge(after, '03:00', '2026-12-29')).toBe(false)
    // 昨天跑过、今天忙碌未跑成（lastRunDate 仍是昨天）→ 下一 tick 继续重试
    expect(shouldTriggerAutoMerge(after, '03:00', '2026-12-28')).toBe(true)
  })
})
