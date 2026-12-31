// autoMergeCompleted.ts - 「录完即合」：已结束的录制场次自动合并为 MP4（事件/索引驱动，不依赖手动扫描或凌晨定时）。
//
// 数据来源：录播服务 GET /api/merge-candidates（返回已结束录制场次 + 真实文件路径），
// 由主进程按固定周期轮询；每个场次只处理一次（状态文件去重 + 输出文件存在性兜底）。
//
// 首启保护：状态文件不存在/损坏时把 since 设为 now - 10 分钟并立即落盘，
// 只接住「刚结束」的场次，避免升级/首次启用时把历史库里几百个旧场次一次性全自动合并。

import { join, dirname } from 'path'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { getIsMerging, setIsMerging } from './mergeState'
import { genSessionBaseName } from '../shared/naming'
import { getErrorMessage } from '../shared/errorMessage'

export interface MergeCandidateFile {
  name: string
  path: string
  size: number
}

export interface MergeCandidate {
  id: string
  dir: string
  platform: string
  owner: string
  title: string
  startMs: number
  endMs: number
  liveId: string | null
  files: MergeCandidateFile[]
  totalSize: number
}

export interface MergeOutcomeLike {
  usedFiles?: string[]
  skippedFiles?: string[]
  warning?: string
}

export interface AutoMergeCompletedConfig {
  outputFolder?: string
  autoMergeAfterRecord?: boolean
  mergedSessions?: unknown[]
}

export interface AutoMergeCompletedDeps {
  /** 拉取 endMs > after 的已结束录制场次（主进程里走录播服务 /api/merge-candidates） */
  fetchCandidates: (after: number) => Promise<MergeCandidate[]>
  /** 合并为 MP4；返回 skippedFiles 非空视为部分完成 */
  mergeFiles: (filePaths: string[], outputPath: string) => Promise<MergeOutcomeLike | void>
  /** 读取最新配置（每次 tick 都取，设置开关即时生效） */
  getConfig: () => AutoMergeCompletedConfig
  /** 合并成功且无跳过分段时记录已合并场次（mergedSessions） */
  recordMergedSession: (filePaths: string[]) => void
  /** 去重/重试状态文件路径（主进程用 userData/auto-merge-after-record.json） */
  statePath: string
  now?: () => number
  log?: (msg: string) => void
}

export type AutoMergeDoneStatus = 'merged' | 'exists' | 'partial' | 'error'

export interface AutoMergeDoneEntry {
  at: number
  status: AutoMergeDoneStatus
  attempts: number
  output?: string
  error?: string
}

export interface AutoMergeCompletedState {
  version: 1
  since: number
  done: Record<string, AutoMergeDoneEntry>
}

export interface AutoMergeCompletedRunner {
  /** 执行一轮；返回本轮成功合并的场次数。并发调用时后到的直接返回 0 */
  tick: () => Promise<number>
  /** 当前内存状态（调试/测试用） */
  getState: () => AutoMergeCompletedState | null
}

const STATE_VERSION = 1
/** 首次运行只接住最近 10 分钟刚结束的场次（不把历史旧场次一次性全合并） */
export const INITIAL_LOOKBACK_MS = 10 * 60 * 1000
/** 单轮最多处理几个场次（串行，避免长时间占用合并锁） */
const MAX_PER_TICK = 5
/** 单个场次最多失败尝试次数 */
const MAX_ATTEMPTS = 3
/** 失败后重试冷却 */
const ERROR_RETRY_MS = 5 * 60 * 1000
/** done 最多保留条数（按 at 淘汰最旧） */
const MAX_DONE = 200
/** 定时器周期 / 启动后首次延迟 */
export const TICK_INTERVAL_MS = 30000
export const FIRST_TICK_DELAY_MS = 12000

const DONE_STATUSES: ReadonlySet<string> = new Set(['merged', 'exists', 'partial', 'error'])

function localDateStr(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function normalizeDone(raw: unknown): Record<string, AutoMergeDoneEntry> {
  const out: Record<string, AutoMergeDoneEntry> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const e = val as Record<string, unknown>
    if (typeof e.status !== 'string' || !DONE_STATUSES.has(e.status)) continue
    if (typeof e.at !== 'number' || !Number.isFinite(e.at)) continue
    const attempts = typeof e.attempts === 'number' && Number.isFinite(e.attempts) && e.attempts > 0 ? Math.floor(e.attempts) : 1
    out[key] = {
      at: e.at,
      status: e.status as AutoMergeDoneStatus,
      attempts,
      ...(typeof e.output === 'string' ? { output: e.output } : {}),
      ...(typeof e.error === 'string' ? { error: e.error } : {})
    }
  }
  return out
}

/** 解析状态文件：仅接受结构完整的 v1；损坏/版本不符一律返回 null（由调用方初始化） */
function parseState(raw: string): AutoMergeCompletedState | null {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const o = data as Record<string, unknown>
  if (o.version !== STATE_VERSION) return null
  if (typeof o.since !== 'number' || !Number.isFinite(o.since) || o.since < 0) return null
  return { version: STATE_VERSION, since: o.since, done: normalizeDone(o.done) }
}

export function createAutoMergeCompleted(deps: AutoMergeCompletedDeps): AutoMergeCompletedRunner {
  const now = deps.now ?? ((): number => Date.now())
  const log = deps.log ?? ((msg: string): void => console.log(msg))

  let state: AutoMergeCompletedState | null = null
  let ticking = false

  function writeState(): boolean {
    if (!state) return false
    if (!deps.statePath) return false
    const tmp = `${deps.statePath}.${process.pid}.${Date.now()}.tmp`
    try {
      mkdirSync(dirname(deps.statePath), { recursive: true })
      writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
      renameSync(tmp, deps.statePath)
      return true
    } catch (e) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp)
      } catch {
        /* 临时文件清理失败不影响主流程 */
      }
      log(`[autoMergeCompleted] 写状态文件失败: ${getErrorMessage(e, String(e))}`)
      return false
    }
  }

  /** 加载状态；首次运行（文件不存在/损坏）初始化为 now - 10 分钟并立即落盘 */
  function ensureState(): AutoMergeCompletedState {
    if (state) return state
    let loaded: AutoMergeCompletedState | null = null
    try {
      loaded = parseState(readFileSync(deps.statePath, 'utf8'))
    } catch {
      /* 文件不存在/不可读：按首次运行处理（loaded 保持 null） */
    }
    if (loaded) {
      state = loaded
      return state
    }
    const since = Math.max(0, now() - INITIAL_LOOKBACK_MS)
    state = { version: STATE_VERSION, since, done: {} }
    log(`[autoMergeCompleted] 首次运行：只自动合并 ${new Date(since).toLocaleString()} 之后结束的场次`)
    writeState()
    return state
  }

  function pruneDone(s: AutoMergeCompletedState): boolean {
    const keys = Object.keys(s.done)
    if (keys.length <= MAX_DONE) return false
    keys.sort((a, b) => (s.done[a].at || 0) - (s.done[b].at || 0))
    const remove = keys.length - MAX_DONE
    for (let i = 0; i < remove; i++) delete s.done[keys[i]]
    return true
  }

  async function tickInner(): Promise<number> {
    const cfg = deps.getConfig()
    if (cfg.autoMergeAfterRecord === false) return 0
    if (!cfg.outputFolder) return 0
    if (getIsMerging()) return 0

    const s = ensureState()
    const after = s.since
    let rawList: unknown
    try {
      rawList = await deps.fetchCandidates(after)
    } catch (e) {
      log(`[autoMergeCompleted] 获取候选场次失败: ${getErrorMessage(e, String(e))}`)
      return 0
    }
    const candidates: MergeCandidate[] = Array.isArray(rawList) ? (rawList as MergeCandidate[]) : []

    const pending = candidates
      .filter((c) => c && typeof c.id === 'string' && Number.isFinite(c.endMs) && c.endMs > after && Array.isArray(c.files) && c.files.length > 0)
      .sort((a, b) => a.endMs - b.endMs)

    let processed = 0
    let mergedCount = 0
    let dirty = false

    for (const c of pending) {
      if (processed >= MAX_PER_TICK) break
      // 其他入口（手动合并/手机端）开始合并：本轮让路，剩余场次下一轮再处理
      if (getIsMerging()) break

      const key = `${c.id}:${c.endMs}`
      const prev = s.done[key]
      if (prev) {
        if (prev.status === 'merged' || prev.status === 'exists' || prev.status === 'partial') continue
        if (prev.status === 'error') {
          if (prev.attempts >= MAX_ATTEMPTS) continue
          if (now() - prev.at < ERROR_RETRY_MS) continue
        }
      }

      const filePaths = c.files.map((f) => (f && typeof f.path === 'string' ? f.path : '')).filter(Boolean)
      if (filePaths.length !== c.files.length) {
        log(`[autoMergeCompleted] 候选场次缺少文件路径，跳过: ${c.title || c.id}`)
        continue
      }

      const startMs = Number.isFinite(c.startMs) && c.startMs > 0 ? c.startMs : c.endMs
      const base = genSessionBaseName({
        title: c.title || c.owner || '未命名',
        date: localDateStr(startMs),
        startTimestamp: startMs
      })
      const outPath = join(cfg.outputFolder, base + '.mp4')
      const nextAttempts = (prev?.attempts || 0) + 1
      processed++

      if (existsSync(outPath)) {
        s.done[key] = { at: now(), status: 'exists', attempts: nextAttempts, output: outPath }
        dirty = true
        log(`[autoMergeCompleted] 输出已存在，跳过: ${base}.mp4`)
        continue
      }

      // 合并互斥锁：与手动合并/手机端/定时合并共用，只在本次自己持有时才释放
      let lockOwned = false
      if (!getIsMerging()) {
        setIsMerging(true)
        lockOwned = true
      }
      try {
        log(`[autoMergeCompleted] 正在合并: ${base}`)
        const outcome = await deps.mergeFiles(filePaths, outPath)
        const skipped = outcome && Array.isArray(outcome.skippedFiles) ? outcome.skippedFiles : []
        if (skipped.length > 0) {
          // 漏段半成品：不记整场已合并（留人工检查/重试），也不重复合并
          s.done[key] = { at: now(), status: 'partial', attempts: nextAttempts, output: outPath }
          dirty = true
          log(`[autoMergeCompleted] 合并有 ${skipped.length} 个分段被跳过，记为部分完成且不记整场: ${base}`)
          continue
        }
        try {
          deps.recordMergedSession(filePaths)
        } catch (e) {
          log(`[autoMergeCompleted] 记录已合并场次失败（不影响合并结果）: ${getErrorMessage(e, String(e))}`)
        }
        s.done[key] = { at: now(), status: 'merged', attempts: nextAttempts, output: outPath }
        dirty = true
        mergedCount++
        log(`[autoMergeCompleted] 合并完成: ${base}.mp4`)
      } catch (e) {
        const message = getErrorMessage(e, String(e))
        s.done[key] = { at: now(), status: 'error', attempts: nextAttempts, output: outPath, error: message }
        dirty = true
        log(`[autoMergeCompleted] 合并失败（第 ${nextAttempts}/${MAX_ATTEMPTS} 次）: ${base} - ${message}`)
      } finally {
        if (lockOwned) setIsMerging(false)
      }
    }

    if (pruneDone(s)) dirty = true
    if (dirty) writeState()
    return mergedCount
  }

  async function tick(): Promise<number> {
    if (ticking) return 0
    ticking = true
    try {
      return await tickInner()
    } catch (e) {
      log(`[autoMergeCompleted] 调度异常: ${getErrorMessage(e, String(e))}`)
      return 0
    } finally {
      ticking = false
    }
  }

  return {
    tick,
    getState: (): AutoMergeCompletedState | null => state
  }
}

// ---------------- 定时调度 ----------------

let completedInterval: NodeJS.Timeout | null = null
let completedFirstTick: NodeJS.Timeout | null = null

/** 启动「录完即合」轮询：启动后 12 秒首轮，此后每 30 秒一轮；防重入（同 tick 不会并发） */
export function startAutoMergeCompletedTimer(deps: AutoMergeCompletedDeps): void {
  if (completedInterval) return
  const runner = createAutoMergeCompleted(deps)
  const run = (): void => {
    void runner.tick()
  }
  completedFirstTick = setTimeout(run, FIRST_TICK_DELAY_MS)
  completedFirstTick.unref?.()
  completedInterval = setInterval(run, TICK_INTERVAL_MS)
  completedInterval.unref?.()
  const log = deps.log ?? ((msg: string): void => console.log(msg))
  log('[autoMergeCompleted] 已启动：启动后 12 秒首轮，此后每 30 秒检查刚结束的录制场次')
}

export function stopAutoMergeCompletedTimer(): void {
  if (completedFirstTick) {
    clearTimeout(completedFirstTick)
    completedFirstTick = null
  }
  if (completedInterval) {
    clearInterval(completedInterval)
    completedInterval = null
  }
}
