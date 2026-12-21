import { describe, it, expect } from 'vitest'
import { resolve } from 'path'
import { selectCleanupTargets, parseSegmentTimestamp } from '../src/main/cleanup'

/**
 * 定时清理「场次联动删除」合同测试。
 *
 * 核心合同：源分段整场到期时，该场次的合并 MP4 必须一起被选中删除——
 * 即使 MP4 自身「按龄判定」不会到期（文件名丢了时间后缀 / mtime 是最近的合并时刻）。
 * 这是旧实现（分段与 MP4 各删各的）必然失败的最小证明。
 *
 * 同时验证保护不变量：
 * - 正在合并 / 正在投稿 / 仍在录制 → 不删；
 * - 同一天同主播多场，只删到期那场，另一场的分段与 MP4 都不动；
 * - 归属未到期场次的 MP4 绝不因自身 mtime 老而被误删。
 */

const IN = resolve('D:/rec/input')
const OUT = resolve('D:/rec/output')

/** 固定基准时间：2026-12-08 15:00（本地时区），保留 7 天 → cutoff = 2026-12-01 15:00 */
const NOW = new Date('2026-12-08T15:00:00').getTime()
const DAYS = 7
const MIN = 60 * 1000
const HOUR = 60 * MIN

interface SegOpts { part?: number; mtime?: number }

/** 构造一个分段文件条目（文件名时间与 mtime 一致，模拟录制完成后的状态） */
function seg(date: string, time: string, title: string, opts: SegOpts = {}) {
  const part = opts.part !== undefined ? `_PART${String(opts.part).padStart(3, '0')}` : ''
  const name = `${date} ${time}-123 ${title}${part}.flv`
  const ts = new Date(`${date}T${time.replace(/-/g, ':')}`).getTime()
  return { path: resolve(IN, title, name), name, mtime: opts.mtime ?? ts }
}

function mp4(name: string, mtime: number) {
  return { path: resolve(OUT, name), name, mtime }
}

const run = (
  segments: ReturnType<typeof seg>[],
  merged: ReturnType<typeof mp4>[],
  extra: Partial<Parameters<typeof selectCleanupTargets>[2]> = {}
) => selectCleanupTargets(segments, merged, { now: NOW, days: DAYS, ...extra })

describe('parseSegmentTimestamp', () => {
  it('解析标准分段文件名的直播时间', () => {
    expect(parseSegmentTimestamp('2026-12-01 10-40-16-123 主播A.flv'))
      .toBe(new Date('2026-12-01T10:40:16').getTime())
  })
  it('兼容 _PART 后缀与其他扩展名', () => {
    expect(parseSegmentTimestamp('2026-12-01 10-40-16-123 主播A_PART002.m4s'))
      .toBe(new Date('2026-12-01T10:40:16').getTime())
  })
  it('解析不到返回 0', () => {
    expect(parseSegmentTimestamp('随便一个文件.flv')).toBe(0)
  })
})

describe('场次联动删除（核心合同）', () => {
  const expiredSegs = [
    seg('2026-12-01', '10-40-16', '主播A'),
    seg('2026-12-01', '11-20-00', '主播A', { part: 1 }),
    seg('2026-12-01', '12-00-00', '主播A', { part: 2 })
  ]

  it('MP4 文件名丢了时间后缀（mtime 是最近的合并时刻）→ 仍随场次一起删除【旧逻辑必失败】', () => {
    const renamed = mp4('主播A_2026-12-01.mp4', NOW - 1 * HOUR) // 昨天刚合并/改名，按龄判定不会到期
    const r = run(expiredSegs, [renamed])
    expect(r.segments.sort()).toEqual(expiredSegs.map((s) => s.path).sort())
    expect(r.mp4s).toEqual([renamed.path])
  })

  it('正常命名的到期场次 → 分段与 MP4 都删除', () => {
    const m = mp4('主播A_2026-12-01_104016.mp4', NOW - 1 * HOUR)
    const r = run(expiredSegs, [m])
    expect(r.segments).toHaveLength(3)
    expect(r.mp4s).toEqual([m.path])
  })

  it('旧格式（…_合并版.mp4）且 mtime 很新 → 按 日期+标题 兜底联动删除', () => {
    const m = mp4('2026-12-01_主播A_2026-12-02_030000_合并版.mp4', NOW - 1 * HOUR)
    const r = run(expiredSegs, [m])
    expect(r.mp4s).toEqual([m.path])
  })

  it('到期场次没有对应 MP4（尚未合并）→ 只删分段（保持现有按龄语义）', () => {
    const r = run(expiredSegs, [])
    expect(r.segments).toHaveLength(3)
    expect(r.mp4s).toEqual([])
  })
})

describe('孤儿 MP4 按龄删除', () => {
  it('无对应分段、直播时间超期 → 删除（即使 mtime 很新）', () => {
    const m = mp4('主播B_2026-11-01_090000.mp4', NOW - 1 * HOUR)
    const r = run([], [m])
    expect(r.mp4s).toEqual([m.path])
  })
  it('无对应分段、直播时间未超期 → 不删', () => {
    const m = mp4('主播C_2026-12-05_200000.mp4', NOW - 30 * 24 * HOUR)
    const r = run([], [m])
    expect(r.mp4s).toEqual([])
  })
  it('文件名完全无法解析 → 回退 mtime 按龄判定', () => {
    const old = mp4('手动整理视频.mp4', NOW - 30 * 24 * HOUR)
    const fresh = mp4('另一个视频.mp4', NOW - 1 * HOUR)
    const r = run([], [old, fresh])
    expect(r.mp4s).toEqual([old.path])
  })
})

describe('未到期场次保护', () => {
  it('场次内最新分段未超期 → 分段与 MP4 都不动', () => {
    const segs = [seg('2026-12-07', '10-40-16', '主播A'), seg('2026-12-07', '12-00-00', '主播A', { part: 1 })]
    const m = mp4('主播A_2026-12-07_104016.mp4', NOW - 1 * HOUR)
    const r = run(segs, [m])
    expect(r.segments).toEqual([])
    expect(r.mp4s).toEqual([])
  })
  it('归属未到期场次的 MP4，自身 mtime 很老也不删（不得按龄误删）', () => {
    const segs = [seg('2026-12-07', '10-40-16', '主播A')]
    const m = mp4('主播A_2026-12-07_104016.mp4', NOW - 30 * 24 * HOUR)
    const r = run(segs, [m])
    expect(r.mp4s).toEqual([])
  })
})

describe('同一天同主播多场：只删到期那场', () => {
  // cutoff = 2026-12-01 15:00：上午场到期，晚上场未到期
  const morning = [seg('2026-12-01', '10-40-16', '主播A'), seg('2026-12-01', '11-30-00', '主播A', { part: 1 })]
  const evening = [seg('2026-12-01', '20-00-00', '主播A'), seg('2026-12-01', '21-00-00', '主播A', { part: 1 })]
  const mMorning = mp4('主播A_2026-12-01_104016.mp4', NOW - 1 * HOUR)
  const mEvening = mp4('主播A_2026-12-01_200000.mp4', NOW - 1 * HOUR)

  it('精确时间匹配：只删上午场的分段与 MP4', () => {
    const r = run([...morning, ...evening], [mMorning, mEvening])
    expect(r.segments.sort()).toEqual(morning.map((s) => s.path).sort())
    expect(r.mp4s).toEqual([mMorning.path])
  })

  it('无时间后缀的 MP4 在同天存在未到期场次时视为歧义 → 不删（宁漏勿误）', () => {
    const ambiguous = mp4('主播A_2026-12-01.mp4', NOW - 1 * HOUR)
    const r = run([...morning, ...evening], [ambiguous, mEvening])
    expect(r.segments.sort()).toEqual(morning.map((s) => s.path).sort())
    expect(r.mp4s).toEqual([])
  })
})

describe('忙碌保护', () => {
  const expiredSegs = [seg('2026-12-01', '10-40-16', '主播A')]
  const m = mp4('主播A_2026-12-01_104016.mp4', NOW - 1 * HOUR)

  it('正在合并 → 本轮整体跳过', () => {
    const r = run(expiredSegs, [m], { isMerging: true })
    expect(r).toEqual({ segments: [], mp4s: [] })
  })

  it('MP4 正在投稿 → 该 MP4 与其场次分段都不删（保持同进同退）', () => {
    const r = run(expiredSegs, [m], { uploadingPaths: [m.path] })
    expect(r).toEqual({ segments: [], mp4s: [] })
  })

  it('投稿中的孤儿 MP4 超期 → 跳过', () => {
    const orphan = mp4('主播B_2026-11-01_090000.mp4', NOW - 1 * HOUR)
    const r = run([], [orphan], { uploadingPaths: [orphan.path] })
    expect(r.mp4s).toEqual([])
  })

  it('场次内任一文件 10 分钟内仍在写入（仍在录制）→ 整场跳过', () => {
    const recording = [
      seg('2026-12-01', '10-40-16', '主播A'),
      seg('2026-12-01', '11-00-00', '主播A', { part: 1, mtime: NOW - 5 * MIN })
    ]
    const r = run(recording, [m])
    expect(r).toEqual({ segments: [], mp4s: [] })
  })
})

describe('边界', () => {
  it('空输入 → 空结果', () => {
    expect(run([], [])).toEqual({ segments: [], mp4s: [] })
  })
  it('days 下限为 1（0/负数按 1 处理）', () => {
    const s = seg('2026-12-08', '10-00-00', '主播A') // 今天，早于 NOW 5 小时
    const r = selectCleanupTargets([s], [], { now: NOW, days: 0 })
    expect(r.segments).toEqual([]) // 1 天内的不删
  })
  it('文件名解析不到时间的分段 → 用 mtime 判定', () => {
    const s = { path: resolve(IN, '杂项', '随便.flv'), name: '随便.flv', mtime: NOW - 30 * 24 * HOUR }
    const r = run([s as ReturnType<typeof seg>], [])
    expect(r.segments).toEqual([s.path])
  })
})