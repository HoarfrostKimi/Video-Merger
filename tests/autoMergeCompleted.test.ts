import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname } from 'path'
import {
  createAutoMergeCompleted,
  INITIAL_LOOKBACK_MS,
  type AutoMergeCompletedDeps,
  type AutoMergeCompletedState,
  type MergeCandidate,
  type MergeOutcomeLike
} from '../src/main/autoMergeCompleted'
import { getIsMerging, setIsMerging } from '../src/main/mergeState'

/**
 * 「录完即合」自动合并器（纯逻辑，注入 deps，不联网/不跑 ffmpeg）。
 * 覆盖：首启 since 保护、输出命名、去重、已存在跳过、部分完成、失败退避与重试上限、
 * 开关/合并锁让路、单轮上限、done 裁剪。
 */

// 2026-11-01 12:00:00（本地时间）→ 输出基础名 测试标题_2026-11-01_120000
const START_MS = new Date(2026, 10, 1, 12, 0, 0, 0).getTime()
const EXPECTED_BASE = '测试标题_2026-11-01_120000'

function makeCandidate(over: Partial<MergeCandidate> = {}): MergeCandidate {
  const startMs = over.startMs ?? START_MS
  const endMs = over.endMs ?? startMs + 60 * 60 * 1000
  return {
    id: 'sess-1',
    dir: 'D:/rec/DouYin/测试主播',
    platform: 'DouYin',
    owner: '测试主播',
    title: '测试标题',
    startMs,
    endMs,
    liveId: null,
    files: [{ name: '2026-11-01 12-00-00-000 测试标题.flv', path: 'D:/rec/DouYin/测试主播/2026-11-01 12-00-00-000 测试标题.flv', size: 100 }],
    totalSize: 100,
    ...over
  }
}

interface HarnessOptions {
  nowValue?: number
  config?: Record<string, unknown>
  merge?: (filePaths: string[], outputPath: string) => Promise<MergeOutcomeLike | void>
}

function setup(candidateList: MergeCandidate[], opts: HarnessOptions = {}) {
  let nowValue = opts.nowValue ?? Math.max(0, ...candidateList.map((c) => c.endMs)) + 60 * 1000
  const calls = {
    fetch: [] as number[],
    merge: [] as Array<{ filePaths: string[]; outputPath: string }>,
    record: [] as string[][],
    mergingDuring: [] as boolean[],
    logs: [] as string[]
  }
  const config: Record<string, unknown> = { outputFolder: outDir, autoMergeAfterRecord: true, ...(opts.config || {}) }
  const deps: AutoMergeCompletedDeps = {
    fetchCandidates: vi.fn(async (after: number) => {
      calls.fetch.push(after)
      return candidateList
    }),
    mergeFiles: vi.fn(async (filePaths: string[], outputPath: string) => {
      calls.merge.push({ filePaths, outputPath })
      calls.mergingDuring.push(getIsMerging())
      if (opts.merge) return opts.merge(filePaths, outputPath)
      return { usedFiles: filePaths, skippedFiles: [] }
    }),
    getConfig: () => config as { outputFolder?: string; autoMergeAfterRecord?: boolean },
    recordMergedSession: vi.fn((paths: string[]) => {
      calls.record.push(paths)
    }),
    statePath,
    now: () => nowValue,
    log: (msg: string) => {
      calls.logs.push(msg)
    }
  }
  return {
    deps,
    calls,
    config,
    runner: createAutoMergeCompleted(deps),
    advance: (ms: number) => {
      nowValue += ms
    },
    readState: (): AutoMergeCompletedState => JSON.parse(readFileSync(statePath, 'utf-8'))
  }
}

let tmp: string
let statePath: string
let outDir: string

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'amc-test-'))
  statePath = join(tmp, 'state', 'auto-merge-after-record.json')
  outDir = join(tmp, 'out')
  mkdirSync(outDir, { recursive: true })
  setIsMerging(false)
})

afterEach(() => {
  setIsMerging(false)
  rmSync(tmp, { recursive: true, force: true })
})

describe('autoMergeCompleted 首启保护', () => {
  it('首次运行 since = now - 10 分钟并立即落盘；endMs <= since 的旧场次不处理', async () => {
    const nowMs = new Date(2026, 11, 20, 10, 0, 0, 0).getTime()
    const oldC = makeCandidate({ id: 'old', startMs: nowMs - 3 * 3600_000, endMs: nowMs - 2 * 3600_000, title: '旧场次' })
    const edgeC = makeCandidate({ id: 'edge', startMs: nowMs - 30 * 60_000, endMs: nowMs - INITIAL_LOOKBACK_MS, title: '恰好等于边界' })
    const freshC = makeCandidate({ id: 'fresh', startMs: nowMs - 60 * 60_000, endMs: nowMs - 60_000, title: '刚结束' })
    const h = setup([oldC, edgeC, freshC], { nowValue: nowMs })
    expect(existsSync(statePath)).toBe(false)

    await h.runner.tick()

    // since 写入状态文件：now - 10 分钟
    const disk = h.readState()
    expect(disk.version).toBe(1)
    expect(disk.since).toBe(nowMs - INITIAL_LOOKBACK_MS)
    expect(h.calls.fetch).toEqual([nowMs - INITIAL_LOOKBACK_MS])

    // 只有 endMs 严格大于 since 的场次被合并
    expect(h.calls.merge).toHaveLength(1)
    expect(h.calls.merge[0].filePaths).toEqual([freshC.files[0].path])
    expect(h.calls.merge[0].outputPath).toBe(join(outDir, '刚结束_2026-12-20_090000.mp4'))
    const doneKeys = Object.keys(disk.done)
    expect(doneKeys).toEqual([`fresh:${freshC.endMs}`])
    expect(disk.done[doneKeys[0]].status).toBe('merged')
  })

  it('已有状态文件时 since 保持不变（重启后不再回退 lookback）', async () => {
    const nowMs = new Date(2026, 11, 20, 10, 0, 0, 0).getTime()
    mkdirSync(dirname(statePath), { recursive: true })
    const since = nowMs - 5 * 24 * 3600_000
    writeFileSync(statePath, JSON.stringify({ version: 1, since, done: {} }), 'utf-8')

    const h = setup([makeCandidate({ startMs: nowMs - 3600_000, endMs: nowMs - 60_000 })], { nowValue: nowMs })
    await h.runner.tick()
    expect(h.calls.fetch).toEqual([since])
    expect(h.readState().since).toBe(since)
  })

  it('状态文件损坏时按首次运行重新初始化 since 并覆盖落盘', async () => {
    const nowMs = new Date(2026, 11, 20, 10, 0, 0, 0).getTime()
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(statePath, '{ 这不是合法 JSON', 'utf-8')

    const h = setup([], { nowValue: nowMs })
    await h.runner.tick()
    expect(h.calls.fetch).toEqual([nowMs - INITIAL_LOOKBACK_MS])
    const disk = h.readState()
    expect(disk.version).toBe(1)
    expect(disk.since).toBe(nowMs - INITIAL_LOOKBACK_MS)
    expect(disk.done).toEqual({})
  })
})

describe('autoMergeCompleted 合并流程', () => {
  it('成功合并：输出名 标题_日期_HHMMSS.mp4，记录场次，状态 merged，重复 tick 不重复合并', async () => {
    const c = makeCandidate()
    const h = setup([c])

    const merged = await h.runner.tick()
    expect(merged).toBe(1)
    expect(h.calls.merge).toHaveLength(1)
    expect(h.calls.merge[0].filePaths).toEqual([c.files[0].path])
    expect(h.calls.merge[0].outputPath).toBe(join(outDir, `${EXPECTED_BASE}.mp4`))
    expect(h.calls.mergingDuring).toEqual([true])
    expect(getIsMerging()).toBe(false)
    expect(h.calls.record).toEqual([[c.files[0].path]])

    const disk = h.readState()
    const entry = disk.done[`${c.id}:${c.endMs}`]
    expect(entry).toMatchObject({ status: 'merged', attempts: 1, output: join(outDir, `${EXPECTED_BASE}.mp4`) })

    // 第二轮：再次拉候选但不重复合并
    const merged2 = await h.runner.tick()
    expect(merged2).toBe(0)
    expect(h.calls.fetch).toHaveLength(2)
    expect(h.calls.merge).toHaveLength(1)
    expect(h.calls.record).toHaveLength(1)
  })

  it('多段场次按文件名顺序传入全部文件路径', async () => {
    const c = makeCandidate({
      id: 'multi',
      files: [
        { name: 'a.flv', path: 'D:/rec/a.flv', size: 10 },
        { name: 'b.flv', path: 'D:/rec/b.flv', size: 20 }
      ],
      totalSize: 30
    })
    const h = setup([c])
    await h.runner.tick()
    expect(h.calls.merge[0].filePaths).toEqual(['D:/rec/a.flv', 'D:/rec/b.flv'])
  })

  it('输出文件已存在：记 exists，不调 mergeFiles / recordMergedSession', async () => {
    writeFileSync(join(outDir, `${EXPECTED_BASE}.mp4`), 'already there')
    const c = makeCandidate()
    const h = setup([c])

    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(0)
    expect(h.calls.record).toHaveLength(0)
    expect(h.readState().done[`${c.id}:${c.endMs}`]).toMatchObject({ status: 'exists', output: join(outDir, `${EXPECTED_BASE}.mp4`) })

    // 第二轮同样不再处理
    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(0)
  })

  it('部分完成（存在跳过分段）：记 partial，不记已合并场次，且不重复合并', async () => {
    const c = makeCandidate()
    const h = setup([c], {
      merge: async (fp) => ({ usedFiles: [fp[0]], skippedFiles: ['D:/rec/missing.flv'], warning: '有分段被跳过' })
    })

    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(1)
    expect(h.calls.record).toHaveLength(0)
    expect(getIsMerging()).toBe(false)
    expect(h.readState().done[`${c.id}:${c.endMs}`].status).toBe('partial')

    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(1)
  })

  it('mergeFiles 返回 void 视为完整成功', async () => {
    const c = makeCandidate()
    const h = setup([c], { merge: async () => undefined })
    await h.runner.tick()
    expect(h.calls.record).toHaveLength(1)
    expect(h.readState().done[`${c.id}:${c.endMs}`].status).toBe('merged')
  })
})

describe('autoMergeCompleted 失败与重试', () => {
  it('失败记 error + attempts，5 分钟内不重试，冷却后可重试并成功', async () => {
    const c = makeCandidate()
    let fail = true
    const h = setup([c], {
      merge: async (fp) => {
        if (fail) throw new Error('ffmpeg 失败')
        return { usedFiles: fp, skippedFiles: [] }
      }
    })

    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(1)
    expect(h.calls.record).toHaveLength(0)
    expect(getIsMerging()).toBe(false)
    let entry = h.readState().done[`${c.id}:${c.endMs}`]
    expect(entry).toMatchObject({ status: 'error', attempts: 1, error: 'ffmpeg 失败' })

    // 立刻再来：冷却中，不重试
    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(1)

    // 差 1ms 到 5 分钟：仍不重试
    h.advance(5 * 60 * 1000 - 1)
    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(1)

    // 冷却结束：重试并成功
    h.advance(1)
    fail = false
    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(2)
    expect(h.calls.record).toHaveLength(1)
    entry = h.readState().done[`${c.id}:${c.endMs}`]
    expect(entry).toMatchObject({ status: 'merged', attempts: 2 })
  })

  it('连续失败 3 次后不再重试（即使冷却已过很久）', async () => {
    const c = makeCandidate()
    const h = setup([c], {
      merge: async () => {
        throw new Error('持续失败')
      }
    })
    await h.runner.tick()
    h.advance(6 * 60 * 1000)
    await h.runner.tick()
    h.advance(6 * 60 * 1000)
    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(3)
    expect(h.readState().done[`${c.id}:${c.endMs}`]).toMatchObject({ status: 'error', attempts: 3 })

    h.advance(24 * 3600 * 1000)
    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(3)
  })
})

describe('autoMergeCompleted 开关 / 合并锁 / 批量上限', () => {
  it('autoMergeAfterRecord === false：不拉候选、不处理、不落盘', async () => {
    const h = setup([makeCandidate()], { config: { autoMergeAfterRecord: false } })
    await h.runner.tick()
    expect(h.calls.fetch).toHaveLength(0)
    expect(h.calls.merge).toHaveLength(0)
    expect(h.deps.fetchCandidates).not.toHaveBeenCalled()
    expect(existsSync(statePath)).toBe(false)
  })

  it('未配置 outputFolder：不拉候选', async () => {
    const h = setup([makeCandidate()], { config: { outputFolder: '' } })
    await h.runner.tick()
    expect(h.calls.fetch).toHaveLength(0)
    expect(h.calls.merge).toHaveLength(0)
  })

  it('getIsMerging() 为真时跳过本轮，释放锁后正常合并', async () => {
    const c = makeCandidate()
    const h = setup([c])
    setIsMerging(true)
    try {
      await h.runner.tick()
      expect(h.calls.fetch).toHaveLength(0)
      expect(h.calls.merge).toHaveLength(0)
    } finally {
      setIsMerging(false)
    }
    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(1)
  })

  it('拉取候选阶段被别的合并抢锁：不合并，下一轮再处理', async () => {
    const c = makeCandidate()
    const h = setup([c])
    const origFetch = h.deps.fetchCandidates
    let grabbed = false
    h.deps.fetchCandidates = async (after: number) => {
      const list = await origFetch(after)
      if (!grabbed) {
        grabbed = true
        setIsMerging(true) // 模拟首轮拉候选期间用户点了手动合并
      }
      return list
    }
    const runner2 = createAutoMergeCompleted(h.deps)
    await runner2.tick()
    expect(h.calls.merge).toHaveLength(0)
    setIsMerging(false)
    await runner2.tick()
    expect(h.calls.merge).toHaveLength(1)
  })

  it('单轮最多处理 5 个场次，其余留到下一轮', async () => {
    const list = Array.from({ length: 7 }, (_, i) =>
      makeCandidate({
        id: `s${i}`,
        title: `场次${i}`,
        startMs: START_MS + i * 60_000,
        endMs: START_MS + i * 60_000 + 30_000,
        files: [{ name: `f${i}.flv`, path: `D:/rec/f${i}.flv`, size: 100 }]
      })
    )
    const h = setup(list)
    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(5)
    // 按 endMs 升序处理（最早的 5 个）
    expect(h.calls.merge.map((m) => m.filePaths[0])).toEqual(['D:/rec/f0.flv', 'D:/rec/f1.flv', 'D:/rec/f2.flv', 'D:/rec/f3.flv', 'D:/rec/f4.flv'])
    expect(Object.keys(h.readState().done)).toHaveLength(5)

    await h.runner.tick()
    expect(h.calls.merge).toHaveLength(7)
    expect(h.calls.record).toHaveLength(7)
  })

  it('done 只保留最近 200 条（按 at 淘汰最旧）', async () => {
    const c = makeCandidate()
    const nowMs = c.endMs + 60_000
    mkdirSync(dirname(statePath), { recursive: true })
    const done: Record<string, unknown> = {}
    for (let i = 0; i < 200; i++) done[`old-${i}:1`] = { at: 1000 + i, status: 'merged', attempts: 1 }
    writeFileSync(statePath, JSON.stringify({ version: 1, since: c.endMs - 60_000, done }), 'utf-8')

    const h = setup([c], { nowValue: nowMs })
    await h.runner.tick()
    const disk = h.readState()
    const keys = Object.keys(disk.done)
    expect(keys).toHaveLength(200)
    expect(disk.done[`${c.id}:${c.endMs}`].status).toBe('merged')
    expect(disk.done['old-0:1']).toBeUndefined()
    expect(disk.done['old-1:1']).toBeDefined()
  })
})
