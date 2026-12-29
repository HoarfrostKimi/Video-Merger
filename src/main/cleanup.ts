// cleanup.ts - 自动清理：以「直播场次」为单位，源分段 + 合并 MP4 联动移至回收站（默认关闭，需显式开启）
//
// 旧实现分段与 MP4 各删各的：MP4 文件名丢失时间后缀（或改名）时回退用文件 mtime
// （= 合并时刻，很新），导致源分段到期被删、合并产物却永远留着。
// 现在改为：整场分段到期 → 该场次的分段与对应 MP4 一起删；孤儿 MP4 保留按龄删除。
//
// 本模块不 import electron：文件删除 / 配置读写 / 状态查询 / 通知全部经 deps 注入或 Node 内置 fs，
// 纯函数 selectCleanupTargets 可被 vitest 直接测试。

import { basename, dirname, join, resolve, relative, isAbsolute } from 'path'
import { existsSync } from 'fs'
import { readdir, stat, unlink, rmdir } from 'fs/promises'
import {
  type MergedSession,
  parseMergedFileName,
  removeMergedSessionsForDeletedMp4
} from './mergedFiles'

const DAY_MS = 24 * 60 * 60 * 1000
const AUTO_CLEAN_INTERVAL_MS = DAY_MS // 每 24 小时检查一次
const RECORDING_IDLE_MS = 10 * 60 * 1000 // 10 分钟内有写入视为仍在录制（与 performScan 一致）
const SESSION_MATCH_TOLERANCE_MS = 5 * 60 * 1000 // MP4 场次时间匹配容差（与 mergedFiles 一致）

/** 从分段文件名解析直播时间戳（与 parseSessionFromFilePaths 规则一致），解析不到返回 0 */
export function parseSegmentTimestamp(fileName: string): number {
  const base = basename(fileName).replace(/\.(flv|m4s|blv)$/i, '').replace(/_PART\d+$/i, '')
  const m = base.match(/^(\d{4}-\d{2}-\d{2}) (\d{2})-(\d{2})-(\d{2})-\d{3}/)
  if (!m) return 0
  const ts = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}`).getTime()
  return Number.isNaN(ts) ? 0 : ts
}

/** 从分段文件名解析 日期/标题（解析不到时日期为空、标题为去扩展名的文件名） */
function parseSegmentMeta(fileName: string): { date: string; title: string } {
  const base = basename(fileName).replace(/\.(flv|m4s|blv)$/i, '').replace(/_PART\d+$/i, '')
  const m = base.match(/^(\d{4}-\d{2}-\d{2}) \d{2}-\d{2}-\d{2}-\d{3}\s*(.+)$/)
  if (m) return { date: m[1], title: m[2].trim() || '未命名' }
  return { date: '', title: base.trim() || '未命名' }
}

/** 从合并 MP4 文件名解析场次开始时间（仅新格式带 HHMMSS 时有值），解析不到返回 0 */
function parseMergedStartTs(fileName: string): number {
  const m = fileName.match(/^.+?_(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})(\d{2})\.mp4$/i)
  if (!m) return 0
  const ts = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}`).getTime()
  return Number.isNaN(ts) ? 0 : ts
}

/** 路径归一化（Windows 大小写不敏感），用于集合比对 */
function normPath(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export interface CleanupSegmentInput { path: string; name: string; mtime: number }
export interface CleanupMergedInput { path: string; name: string; mtime: number }

export interface CleanupSelectOptions {
  now: number
  /** 保留天数（下限 1） */
  days: number
  /** 同场直播最大分段间隔（小时），默认 2.5，与 performScan 一致 */
  maxIntervalHours?: number
  /** 正在合并 → 本轮整体跳过 */
  isMerging?: boolean
  /** 正在投稿（插件文件服务已注册 / CDP 投稿中）的 MP4 绝对路径 */
  uploadingPaths?: string[]
}

export interface CleanupSelection { segments: string[]; mp4s: string[] }

interface SegmentSession {
  date: string
  title: string
  startTs: number
  lastTs: number
  files: CleanupSegmentInput[]
  /** 场次内任一文件最近仍在写入 → 视为仍在录制 */
  recording: boolean
  expired: boolean
}

/** 按 performScan 同款规则把分段归成场次（同标题且间隔 ≤ maxIntervalHours，支持回查已有分组） */
function groupSegmentsIntoSessions(
  segments: CleanupSegmentInput[],
  maxIntervalHours: number,
  now: number,
  cutoff: number
): SegmentSession[] {
  const maxGap = maxIntervalHours * 60 * 60 * 1000
  const items = segments
    .map((s) => {
      const meta = parseSegmentMeta(s.name)
      const ts = parseSegmentTimestamp(s.name) || s.mtime
      return { ...s, ...meta, ts }
    })
    .sort((a, b) => a.ts - b.ts)

  const sessions: SegmentSession[] = []
  let cur: SegmentSession | null = null
  for (const it of items) {
    let owner: SegmentSession
    if (!cur) {
      cur = { date: it.date, title: it.title, startTs: it.ts, lastTs: it.ts, files: [], recording: false, expired: false }
      owner = cur
    } else if (it.title === cur.title && it.ts - cur.lastTs <= maxGap) {
      owner = cur
    } else {
      const matched = sessions.find((g) => g.title === it.title && it.ts - g.lastTs <= maxGap)
      if (matched) {
        owner = matched
      } else {
        sessions.push(cur)
        cur = { date: it.date, title: it.title, startTs: it.ts, lastTs: it.ts, files: [], recording: false, expired: false }
        owner = cur
      }
    }
    owner.files.push({ path: it.path, name: it.name, mtime: it.mtime })
    owner.lastTs = Math.max(owner.lastTs, it.ts)
    owner.startTs = Math.min(owner.startTs, it.ts)
  }
  if (cur) sessions.push(cur)

  for (const s of sessions) {
    s.recording = s.files.some((f) => now - f.mtime < RECORDING_IDLE_MS)
    s.expired = s.lastTs < cutoff
  }
  return sessions
}

/**
 * 纯函数：选出本轮应删除的分段与合并 MP4。
 *
 * 规则：
 * 1. 正在合并 → 空结果（下一轮再试）。
 * 2. 场次整体到期（最晚分段 < cutoff）且不在录制中 → 删整场分段 + 联动 MP4；
 *    联动 MP4 优先按 新格式开始时间 ±5 分钟精确匹配，丢失时间信息时按 (日期,标题)
 *    兜底——但同天同标题还存在未到期场次时视为歧义，宁漏勿误。
 * 3. 归属任何场次（含未到期）的 MP4 不走按龄删除，防止误删活跃场次的产物。
 * 4. 孤儿 MP4（无对应场次）按自身直播时间（解析不到用 mtime）超期删除。
 * 5. 投稿中的 MP4 → 跳过该 MP4；若它归属某到期场次，则整场跳过（同进同退）。
 */
export function selectCleanupTargets(
  segments: CleanupSegmentInput[],
  merged: CleanupMergedInput[],
  opts: CleanupSelectOptions
): CleanupSelection {
  if (opts.isMerging) return { segments: [], mp4s: [] }
  const days = Math.max(1, opts.days)
  const cutoff = opts.now - days * DAY_MS
  const uploading = new Set((opts.uploadingPaths || []).map(normPath))

  const sessions = groupSegmentsIntoSessions(segments, opts.maxIntervalHours ?? 2.5, opts.now, cutoff)

  // 为每个 MP4 找归属场次
  interface Mp4Link { file: CleanupMergedInput; session: SegmentSession | null; ambiguous: boolean }
  const links: Mp4Link[] = merged.map((m) => {
    const meta = parseMergedFileName(m.name)
    if (!meta.date || !meta.title) return { file: m, session: null, ambiguous: false }
    const candidates = sessions.filter((s) => s.date === meta.date && s.title === meta.title)
    if (candidates.length === 0) return { file: m, session: null, ambiguous: false }
    const startTs = parseMergedStartTs(m.name)
    if (startTs > 0) {
      const precise = candidates.find((s) => Math.abs(startTs - s.startTs) <= SESSION_MATCH_TOLERANCE_MS)
      if (precise) return { file: m, session: precise, ambiguous: false }
    }
    // 无时间信息（或时间对不上任何一场）：仅当所有候选场次都到期时才敢兜底归属
    if (candidates.every((s) => s.expired)) {
      // 归属到期候选中开始时间最接近的一场（无时间信息时取第一场，删除范围一致）
      const owner = startTs > 0
        ? candidates.reduce((a, b) => (Math.abs(startTs - a.startTs) <= Math.abs(startTs - b.startTs) ? a : b))
        : candidates[0]
      return { file: m, session: owner, ambiguous: false }
    }
    return { file: m, session: null, ambiguous: true }
  })

  const segOut = new Set<string>()
  const mp4Out = new Set<string>()

  for (const s of sessions) {
    if (!s.expired || s.recording) continue
    const linked = links.filter((l) => l.session === s)
    // 该场次的 MP4 正在投稿 → 整场跳过，保持分段与产物同进同退
    if (linked.some((l) => uploading.has(normPath(l.file.path)))) continue
    for (const f of s.files) segOut.add(f.path)
    for (const l of linked) mp4Out.add(l.file.path)
  }

  // 孤儿 MP4：无归属场次且非歧义 → 按龄删除（直播时间优先，解析不到用 mtime）
  for (const l of links) {
    if (l.session || l.ambiguous) continue
    if (uploading.has(normPath(l.file.path))) continue
    const meta = parseMergedFileName(l.file.name)
    const liveTs = parseMergedStartTs(l.file.name)
    const ageBasis = liveTs || (meta.date ? new Date(`${meta.date}T23:59:59`).getTime() : 0) || l.file.mtime
    const basis = Number.isNaN(ageBasis) ? l.file.mtime : ageBasis
    if (basis < cutoff) mp4Out.add(l.file.path)
  }

  return { segments: [...segOut], mp4s: [...mp4Out] }
}

/** 递归列出目录下指定扩展名的文件（含主播子目录），可排除某些目录（如输出目录）。
 *  异步收集 + 并发池 stat，避免同步 I/O 冻结主进程。 */
export async function listVideoFiles(
  folder: string | undefined,
  re: RegExp,
  opts: { depth?: number; exclude?: string[] } = {}
): Promise<Array<{ path: string; name: string; mtime: number }>> {
  const exclude = opts.exclude ?? []
  const candidates: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > (opts.depth ?? 32)) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return // 目录不可读
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (exclude.some((e) => e && normPath(e) === normPath(full))) continue
      if (entry.isFile()) {
        if (re.test(entry.name)) candidates.push(full)
      } else if (entry.isDirectory()) {
        await walk(full, depth + 1)
      }
    }
  }
  if (folder && existsSync(folder)) await walk(folder, opts.depth ?? 0)

  const out: Array<{ path: string; name: string; mtime: number }> = []
  let idx = 0
  const worker = async (): Promise<void> => {
    while (idx < candidates.length) {
      const full = candidates[idx++]
      try {
        const st = await stat(full)
        out.push({ path: full, name: basename(full), mtime: st.mtimeMs })
      } catch { /* 跳过读不到的项 */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, candidates.length) }, () => worker()))
  return out
}

/** 自动清理依赖注入：保持本模块与 electron / index.ts 解耦 */
export interface CleanupDeps {
  loadConfig(): {
    inputFolder?: string
    inputFolder2?: string
    outputFolder?: string
    autoCleanEnabled?: boolean
    autoCleanDays?: number
    maxIntervalHours?: number
    mergedSessions?: MergedSession[]
  }
  saveConfig(patch: { mergedSessions?: MergedSession[] }): void
  isMerging(): boolean
  /** 正在投稿的 MP4 绝对路径（插件文件服务已注册 + CDP 投稿中） */
  getUploadingMp4Paths(): string[]
  /** 扫描输出目录的合并产物（mtime 为直播时间戳，解析不到时退回文件时间） */
  scanMergedFolder(outputFolder: string): Promise<CleanupMergedInput[]>
  /** 将文件移至系统回收站（由主进程注入 shell.trashItem，保持本模块不 import electron） */
  trashFile(path: string): Promise<void>
  /** 删除完成后失效缓存并通知渲染进程 / 手机端 */
  onFilesChanged(): void
}

/**
 * 自动清理：以场次为单位，把超过保留天数的分段源文件与合并 MP4 移至回收站（可恢复）。
 * 安全红线：仅在用户显式开启（autoCleanEnabled === true）时执行；未配置/undefined 一律视为关闭。
 */
export async function autoCleanupOldFiles(deps: CleanupDeps, reason = 'schedule'): Promise<{ segments: number; mp4: number }> {
  const cfg = deps.loadConfig()
  if (cfg.autoCleanEnabled !== true) return { segments: 0, mp4: 0 }
  const days = Math.max(1, cfg.autoCleanDays ?? 7)

  // 1) 收集分段（inputFolder / inputFolder2，递归含主播子目录；排除输出目录）
  const segments: CleanupSegmentInput[] = []
  const seenInputDirs = new Set<string>()
  for (const folder of [cfg.inputFolder, cfg.inputFolder2].filter(Boolean) as string[]) {
    const key = normPath(folder)
    if (seenInputDirs.has(key)) continue
    seenInputDirs.add(key)
    segments.push(...await listVideoFiles(folder, /\.(flv|m4s|blv)$/i, { exclude: [cfg.outputFolder || ''] }))
  }

  // 2) 收集合并产物
  const merged = cfg.outputFolder ? await deps.scanMergedFolder(cfg.outputFolder) : []

  // 3) 纯函数选出删除目标（场次联动 + 忙碌保护）
  const selection = selectCleanupTargets(segments, merged, {
    now: Date.now(),
    days,
    maxIntervalHours: cfg.maxIntervalHours,
    isMerging: deps.isMerging(),
    uploadingPaths: deps.getUploadingMp4Paths()
  })

  if (selection.segments.length === 0 && selection.mp4s.length === 0) {
    console.log(`[autoCleanup] (${reason}) 无超过 ${days} 天的文件（或全部被保护）`)
    return { segments: 0, mp4: 0 }
  }

  let nSeg = 0
  let nMp4 = 0
  const deletedSegPaths: string[] = []
  const deletedMp4Names: string[] = []
  // TOCTOU 收敛：删除循环期间每次复查是否开始合并、文件 mtime 是否最近有变化（仍在写入/新被替换）
  const selectionNow = Date.now()
  for (const p of selection.segments) {
    if (deps.isMerging()) { console.warn('[autoCleanup] 检测到开始合并，中止剩余清理'); break }
    try {
      if (!existsSync(p)) continue
      const st = await stat(p)
      if (!st.isFile() || selectionNow - st.mtimeMs < RECORDING_IDLE_MS) continue
      await deps.trashFile(p); nSeg++; deletedSegPaths.push(p)
    } catch (e) {
      console.warn('[autoCleanup] 片段移至回收站失败:', p, e)
    }
  }
  for (const p of selection.mp4s) {
    if (deps.isMerging()) { console.warn('[autoCleanup] 检测到开始合并，中止剩余清理'); break }
    try {
      if (!existsSync(p)) continue
      const st = await stat(p)
      if (!st.isFile()) continue
      await deps.trashFile(p); nMp4++; deletedMp4Names.push(basename(p))
    } catch (e) {
      console.warn('[autoCleanup] 合并视频移至回收站失败:', p, e)
    }
  }

  // 只对实际删除成功的 MP4 清理场次记录（删除失败却清记录会导致场次重新出现）
  if (deletedMp4Names.length) {
    const cfg2 = deps.loadConfig()
    let sessions = cfg2.mergedSessions || []
    for (const name of deletedMp4Names) sessions = removeMergedSessionsForDeletedMp4(sessions, name)
    if (sessions.length !== (cfg2.mergedSessions || []).length) deps.saveConfig({ mergedSessions: sessions })
  }

  // 分段删完后顺手移除空的主播子目录（只删空目录，绝不删输入根目录本身）
  await pruneEmptyStreamerDirs(deletedSegPaths, [cfg.inputFolder, cfg.inputFolder2].filter(Boolean) as string[])

  deps.onFilesChanged()
  console.log(`[autoCleanup] (${reason}) 保留 ${days} 天：片段 ${nSeg} 个、合并视频 ${nMp4} 个 已移至回收站（场次联动）`)
  return { segments: nSeg, mp4: nMp4 }
}

/** dir 是否严格位于 root 之内（不含 root 本身） */
function isInsideDir(root: string, dir: string): boolean {
  const rel = relative(normPath(root), normPath(dir))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** 自底向上移除因清理而变空的子目录；到达输入根目录即停（根目录即使为空也不删） */
async function pruneEmptyStreamerDirs(deletedPaths: string[], inputRoots: string[]): Promise<void> {
  const dirs = new Set(deletedPaths.map((p) => dirname(p)))
  for (let dir of dirs) {
    // 逐级向上（与 listVideoFiles 默认递归深度一致），且绝不越过输入根
    for (let i = 0; i < 32; i++) {
      if (!inputRoots.some((r) => isInsideDir(r, dir))) break
      try {
        const entries = await readdir(dir)
        if (entries.length > 0) break
        await rmdir(dir) // rmdir 只能删空目录，天然安全
        console.log('[autoCleanup] 移除空目录:', dir)
      } catch {
        break // 不存在 / 无权限 / 非空，停止向上
      }
      dir = dirname(dir)
    }
  }
}

/** 清理上次异常退出残留的合并/转换临时文件（临时产物写在输出目录内，启动时必无任务在跑，可安全删除） */
export async function cleanupStaleMergeTemps(outputFolder: string | undefined): Promise<void> {
  if (!outputFolder) return
  try {
    const entries = await readdir(outputFolder)
    for (const name of entries) {
      if (/^\.(merge-tmp|convert-temp)-.+\.mp4$/i.test(name)) {
        try {
          await unlink(join(outputFolder, name))
          console.log('[cleanupStaleMergeTemps] 清理残留临时文件:', name)
        } catch { /* 占用中或已删除，忽略 */ }
      }
    }
  } catch { /* 目录不存在 */ }
}

let autoCleanupTimers: { startup: NodeJS.Timeout | null; interval: NodeJS.Timeout | null } = { startup: null, interval: null }

/**
 * 启动自动清理调度：应用启动 30 秒后跑一次 + 每 24 小时一次。
 * 定时器无条件创建，开关只在执行时判断 → 设置里开/关、改天数即时生效，无需重启。
 */
export function startAutoCleanup(deps: CleanupDeps): void {
  if (autoCleanupTimers.interval) return
  autoCleanupTimers.startup = setTimeout(() => {
    autoCleanupTimers.startup = null
    autoCleanupOldFiles(deps, 'startup').catch((e) => console.error('[autoCleanup] 启动清理异常:', e))
  }, 30 * 1000)
  autoCleanupTimers.interval = setInterval(() => {
    autoCleanupOldFiles(deps, 'schedule').catch((e) => console.error('[autoCleanup] 定时清理异常:', e))
  }, AUTO_CLEAN_INTERVAL_MS)
  console.log('[autoCleanup] 调度已启动：每 24 小时检查一次（仅显式开启时执行，删除进回收站）')
}

/** 停止自动清理调度（应用退出时调用） */
export function stopAutoCleanup(): void {
  if (autoCleanupTimers.startup) { clearTimeout(autoCleanupTimers.startup); autoCleanupTimers.startup = null }
  if (autoCleanupTimers.interval) { clearInterval(autoCleanupTimers.interval); autoCleanupTimers.interval = null }
}