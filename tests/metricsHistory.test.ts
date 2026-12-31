import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendMetricsSample,
  getMetricsHistoryPath,
  readMetricsSamples,
  readMetricsTrend,
  summarizeMetricsHistory,
  METRICS_HISTORY_MAX_AFTER_PRUNE,
  METRICS_HISTORY_MAX_LINES,
  DEFAULT_METRICS_WINDOW_MS,
} from '../src/main/metricsHistory'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vm-metrics-history-'))
})

afterEach(() => {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
})

const EMPTY_SUMMARY = {
  samples: 0,
  peakRssMB: null,
  peakHeapUsedMB: null,
  peakEventLoopP99Ms: null,
  maxRecording: null,
  peakBackoffRooms: null,
}

describe('getMetricsHistoryPath', () => {
  it('约定为 <userData>/recorder/metrics-history.jsonl', () => {
    const p = getMetricsHistoryPath(dir)
    expect(p).toBe(join(dir, 'recorder', 'metrics-history.jsonl'))
  })

  it('导出默认阈值常量', () => {
    expect(METRICS_HISTORY_MAX_LINES).toBe(5000)
    expect(METRICS_HISTORY_MAX_AFTER_PRUNE).toBe(4000)
    expect(DEFAULT_METRICS_WINDOW_MS).toBe(24 * 60 * 60 * 1000)
  })
})

describe('appendMetricsSample 追加采样', () => {
  it('自动创建目录并写入白名单数值；非白名单字段/非有限数字被忽略', () => {
    const file = getMetricsHistoryPath(dir)
    expect(existsSync(file)).toBe(false)

    const ok = appendMetricsSample(
      file,
      {
        ok: true,
        engine: 'video-merger-recorder',
        token: 'leak-token',
        pid: 4321,
        rssMB: 85.345,
        heapUsedMB: 42.16,
        eventLoopDelayP99Ms: 12.34,
        rooms: 8,
        recording: 2,
        backoffRooms: 1,
        nested: { a: 1 },
      },
      1700000000000
    )
    expect(ok).toBe(true)
    const lines = readFileSync(file, 'utf-8').trim().split('\n')
    expect(lines).toHaveLength(1)
    const row = JSON.parse(lines[0])
    expect(row).toEqual({
      ts: 1700000000000,
      rssMB: 85.35,
      heapUsedMB: 42.16,
      eventLoopDelayP99Ms: 12.34,
      rooms: 8,
      recording: 2,
      backoffRooms: 1,
    })
    expect(lines[0]).not.toContain('leak-token')
    expect(lines[0]).not.toContain('nested')
  })

  it('非有限数字 / 字符串数字 / null 被忽略；没有任何合法数值时不写文件并返回 false', () => {
    const file = getMetricsHistoryPath(dir)
    expect(appendMetricsSample(file, null, 1000)).toBe(false)
    expect(appendMetricsSample(file, undefined, 1000)).toBe(false)
    expect(appendMetricsSample(file, {}, 1000)).toBe(false)
    expect(appendMetricsSample(file, { rssMB: Number.NaN, heapUsedMB: Infinity, rooms: '3', recording: null }, 1000)).toBe(false)
    expect(existsSync(file)).toBe(false)

    expect(appendMetricsSample(file, { rssMB: Number.NaN, heapUsedMB: 10, rooms: '3', recording: 1 }, 1000)).toBe(true)
    const row = JSON.parse(readFileSync(file, 'utf-8').trim())
    expect(row).toEqual({ ts: 1000, heapUsedMB: 10, recording: 1 })
  })

  it('文件路径不可写（目录）时返回 false 不抛异常', () => {
    const asDir = join(dir, 'blocked')
    mkdirSync(asDir, { recursive: true })
    expect(appendMetricsSample(asDir, { rssMB: 10 }, 1000)).toBe(false)
  })
})

describe('readMetricsSamples 读取与容错', () => {
  it('逐行解析并跳过坏行 / 非对象 / 缺 ts 行；按 ts 升序返回', () => {
    const file = getMetricsHistoryPath(dir)
    mkdirSync(join(dir, 'recorder'), { recursive: true })
    const now = 1_700_000_100_000
    writeFileSync(
      file,
      [
        JSON.stringify({ ts: now - 1000, rssMB: 30 }),
        '{ broken json',
        '',
        '[1,2,3]',
        JSON.stringify({ rssMB: 99 }),
        JSON.stringify({ ts: 'not-a-number', rssMB: 50 }),
        JSON.stringify({ ts: now - 5000, rssMB: 20, recording: 1, extra: 'drop' }),
        JSON.stringify({ ts: now - 2000, rssMB: 'oops', heapUsedMB: 10 }),
      ].join('\n'),
      'utf-8'
    )

    const samples = readMetricsSamples(file, { now })
    expect(samples.map((s) => s.ts)).toEqual([now - 5000, now - 2000, now - 1000])
    expect(samples[0]).toEqual({ ts: now - 5000, rssMB: 20, recording: 1 })
    expect(samples[1]).toEqual({ ts: now - 2000, heapUsedMB: 10 })
    expect(samples[2]).toEqual({ ts: now - 1000, rssMB: 30 })
  })

  it('按窗口过滤：仅返回 ts >= now - windowMs 的样本', () => {
    const file = getMetricsHistoryPath(dir)
    const now = 1_700_100_000_000
    const H = 60 * 60 * 1000
    appendMetricsSample(file, { rssMB: 10 }, now - 30 * H)
    appendMetricsSample(file, { rssMB: 20 }, now - 23 * H)
    appendMetricsSample(file, { rssMB: 30 }, now - 2 * H)
    appendMetricsSample(file, { rssMB: 40 }, now)

    const day = readMetricsSamples(file, { now })
    expect(day.map((s) => s.rssMB)).toEqual([20, 30, 40])
    const twoHours = readMetricsSamples(file, { now, windowMs: 3 * H })
    expect(twoHours.map((s) => s.rssMB)).toEqual([30, 40])
    expect(readMetricsSamples(file, { now: now + 100 * H })).toEqual([])
  })

  it('文件不存在或不可读时返回空数组', () => {
    expect(readMetricsSamples(join(dir, 'nope.jsonl'))).toEqual([])
    const asDir = join(dir, 'as-dir')
    mkdirSync(asDir, { recursive: true })
    expect(readMetricsSamples(asDir)).toEqual([])
  })
})

describe('summarizeMetricsHistory / readMetricsTrend 摘要', () => {
  it('按最近 24h 计算样本数与各项峰值', () => {
    const file = getMetricsHistoryPath(dir)
    const now = 1_700_200_000_000
    const H = 60 * 60 * 1000
    // 窗口外的高值不应计入
    appendMetricsSample(file, { rssMB: 999, heapUsedMB: 999, eventLoopDelayP99Ms: 999, recording: 9, backoffRooms: 9 }, now - 30 * H)
    appendMetricsSample(file, { rssMB: 81.2, heapUsedMB: 40.1, eventLoopDelayP99Ms: 12.5, rooms: 4, recording: 1, backoffRooms: 0 }, now - 3 * H)
    appendMetricsSample(file, { rssMB: 120.45, heapUsedMB: 55.3, eventLoopDelayP99Ms: 33.4, rooms: 7, recording: 3, backoffRooms: 2 }, now - 2 * H)
    appendMetricsSample(file, { rssMB: 90, heapUsedMB: 48, eventLoopDelayP99Ms: 20, rooms: 5, recording: 2, backoffRooms: 1 }, now - H)

    const summary = summarizeMetricsHistory(file, { now })
    expect(summary).toEqual({
      samples: 3,
      peakRssMB: 120.45,
      peakHeapUsedMB: 55.3,
      peakEventLoopP99Ms: 33.4,
      maxRecording: 3,
      peakBackoffRooms: 2,
    })

    // 窗口内样本只有部分字段时，峰值只取已有字段
    const partial = summarizeMetricsHistory(file, { now, windowMs: 0.5 * H })
    expect(partial.samples).toBe(0)
    expect(partial).toEqual(EMPTY_SUMMARY)
  })

  it('缺失字段在 Peaks 里保持 null（不当作 0）', () => {
    const file = getMetricsHistoryPath(dir)
    const now = 1_700_300_000_000
    appendMetricsSample(file, { rssMB: 50 }, now - 1000)
    appendMetricsSample(file, { recording: 0 }, now - 500)
    const summary = summarizeMetricsHistory(file, { now })
    expect(summary.samples).toBe(2)
    expect(summary.peakRssMB).toBe(50)
    expect(summary.peakHeapUsedMB).toBeNull()
    expect(summary.peakEventLoopP99Ms).toBeNull()
    expect(summary.maxRecording).toBe(0)
    expect(summary.peakBackoffRooms).toBeNull()
  })

  it('文件不存在时返回空摘要；readMetricsTrend 直接按 userData 约定路径读取', () => {
    expect(summarizeMetricsHistory(join(dir, 'missing.jsonl'))).toEqual(EMPTY_SUMMARY)
    expect(readMetricsTrend(dir)).toEqual(EMPTY_SUMMARY)

    const now = 1_700_400_000_000
    const file = getMetricsHistoryPath(dir)
    appendMetricsSample(file, { rssMB: 70.5, recording: 2 }, now - 1000)
    expect(readMetricsTrend(dir, { now })).toEqual({
      samples: 1,
      peakRssMB: 70.5,
      peakHeapUsedMB: null,
      peakEventLoopP99Ms: null,
      maxRecording: 2,
      peakBackoffRooms: null,
    })
    // 目录指向非法路径也不抛
    expect(readMetricsTrend(join(dir, 'missing.jsonl'))).toEqual(EMPTY_SUMMARY)
  })
})

describe('历史文件裁剪', () => {
  it('默认阈值：超过 5000 行后追加会触发裁剪，保留最近 4000 行且最新样本仍存在', () => {
    const file = getMetricsHistoryPath(dir)
    mkdirSync(join(dir, 'recorder'), { recursive: true })
    const now = 1_700_500_000_000
    const total = METRICS_HISTORY_MAX_LINES + 1
    const rows: string[] = []
    for (let i = 0; i < total; i++) {
      rows.push(JSON.stringify({ ts: now - (total - i) * 1000, rssMB: 10 + (i % 5) }))
    }
    writeFileSync(file, `${rows.join('\n')}\n`, 'utf-8')

    const ok = appendMetricsSample(file, { rssMB: 88.8, recording: 1 }, now)
    expect(ok).toBe(true)
    const lines = readFileSync(file, 'utf-8').trim().split('\n')
    expect(lines.length).toBe(METRICS_HISTORY_MAX_AFTER_PRUNE)
    expect(lines.length).toBeLessThan(total + 1)
    const last = JSON.parse(lines[lines.length - 1])
    expect(last).toEqual({ ts: now, rssMB: 88.8, recording: 1 })
    // 保留的是最近的数据：第一行对应原 rows 中「总行数 - 保留行数」位置，最早的一批旧样本被丢弃
    const expectedFirst = JSON.parse(rows[total + 1 - METRICS_HISTORY_MAX_AFTER_PRUNE])
    const first = JSON.parse(lines[0])
    expect(first).toEqual(expectedFirst)
    expect(first.ts).toBeGreaterThan(JSON.parse(rows[0]).ts)
  })

  it('注入小阈值便于验证：超过 maxLines 后重写为最多 maxAfterPrune 行，并丢弃超过 keepMs 的旧样本', () => {
    const file = getMetricsHistoryPath(dir)
    const now = 1_700_600_000_000
    const MIN = 60 * 1000
    // 前 10 条是 10 天前的旧样本（超过默认 3 天保留期）
    for (let i = 0; i < 10; i++) {
      appendMetricsSample(file, { rssMB: 5 }, now - 10 * 24 * 60 * MIN)
    }
    // 再写 25 条最近样本：第 11 条起（含旧样本共 11 行）超过 maxLines=10 触发裁剪
    for (let i = 0; i < 25; i++) {
      const ok = appendMetricsSample(file, { rssMB: 20 + i, recording: 1 }, now - (25 - i) * MIN, {
        maxLines: 10,
        maxAfterPrune: 15,
      })
      expect(ok).toBe(true)
    }
    const lines = readFileSync(file, 'utf-8').trim().split('\n')
    expect(lines.length).toBeLessThanOrEqual(15)
    const samples = readMetricsSamples(file, { now })
    expect(samples.length).toBe(lines.length)
    // 旧样本已被丢弃，保留的都是最近 25 分钟内的
    expect(samples.every((s) => s.ts >= now - 25 * MIN)).toBe(true)
    expect(samples[samples.length - 1]).toEqual({ ts: now - MIN, rssMB: 44, recording: 1 })
    // 没有残留 tmp 文件
    expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false)
  })
})
