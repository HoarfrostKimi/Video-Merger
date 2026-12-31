// autoMerge.ts - 定时自动合并：扫描 → 合并昨天未完成的场次 → 按开关决定是否投稿
// 补跑与重试策略：到达设定时间后，只要当天还未完整跑过一轮就执行（关机错过时间点启动后补跑一次；
// 正被手动合并占用时下一 tick 自动重试，不提前消耗当天完成记录）。

import { join } from 'path'
import { existsSync } from 'fs'
import { loadConfig } from './config'
import { getIsMerging, setIsMerging } from './mergeState'
import { performScan } from './scan'
import { mergeScanGroups, isFullMergeComplete } from './scanUtils'
import { getInputFolders } from '../shared/inputFolders'
import { isSessionMerged } from './mergedFiles'
import { mergeVideos, type MergeVideoOutcome } from './ffmpeg'
import { genSessionBaseName } from '../shared/naming'
import { computePostMergePlan } from '../shared/postMergePlan'
import { getErrorMessage } from '../shared/errorMessage'

export interface AutoMergeDeps {
  /** 合并成功且未跳过文件时记录场次 */
  recordMergedSessionFromPaths: (paths: string[]) => void
  /** 投稿（CDP 或插件流程，由主进程统一分派） */
  uploadMergedFiles: (filePaths: string[]) => Promise<{ fileUrls: string[]; ok?: boolean; error?: string }>
  /** 持久化当天定时合并已完成日期（未注入时退化为进程内记录，方便测试） */
  saveLastRunDate?: (date: string) => void
}

let memoryLastRunDate = ''
let autoMergeTimer: NodeJS.Timeout | null = null
let autoMergeInFlight = false

function localDateStr(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function normalizeOutcome(raw: unknown, filePaths: string[]): MergeVideoOutcome {
  if (raw && typeof raw === 'object' && Array.isArray((raw as MergeVideoOutcome).usedFiles)) {
    return raw as MergeVideoOutcome
  }
  // 兼容旧测试桩返回 undefined / string
  return { warning: typeof raw === 'string' ? raw : undefined, usedFiles: filePaths, skippedFiles: [] }
}

export async function runAutoMerge(deps: AutoMergeDeps): Promise<boolean> {
  const cfg = loadConfig()
  if (!cfg.autoMergeEnabled) return false
  if (!cfg.inputFolder || !cfg.outputFolder) {
    console.log('[autoMerge] 未配置输入/输出文件夹，跳过')
    return false
  }
  if (getIsMerging() || autoMergeInFlight) {
    console.log('[autoMerge] 当前正在合并，稍后重试本次')
    return false
  }

  autoMergeInFlight = true
  let mergeLockOwned = false
  try {
    console.log('[autoMerge] ===== 开始定时合并 =====')
    const maxIntervalHours = cfg.maxIntervalHours || 2.5
    const inputDirs = getInputFolders(cfg)
    const lists: Awaited<ReturnType<typeof performScan>>['folders'][] = []
    for (const dir of inputDirs) {
      const scanned = await performScan(dir, maxIntervalHours, cfg.outputFolder, true)
      lists.push(scanned.folders)
    }
    const folders = mergeScanGroups(lists)
    const hidden = new Set(cfg.hiddenFolderKeys || [])
    const sessions = cfg.mergedSessions || []

    // 保守策略保留「只合并昨天」（界面文案已说明），跨午夜以直播首日归昨天口径
    const yesterdayD = new Date()
    yesterdayD.setDate(yesterdayD.getDate() - 1)
    const yesterday = localDateStr(yesterdayD)

    const pending = folders.filter((f) => {
      if (f.date !== yesterday) return false
      if (hidden.has(f.key) || hidden.has(`${f.date}_${f.title}`)) return false
      return !isSessionMerged(sessions, f.date, f.title, f.startTimestamp, f.lastTimestamp)
    })

    if (!pending.length) {
      console.log(`[autoMerge] 没有待合并的场次（仅处理昨天 ${yesterday}）`)
      return true
    }
    console.log(`[autoMerge] 发现 ${pending.length} 个待合并场次（昨天 ${yesterday}）`)
    if (getIsMerging()) return false

    setIsMerging(true)
    mergeLockOwned = true
    const mergedPaths: string[] = []
    try {
      for (const f of pending) {
        const base = genSessionBaseName(f)
        const outPath = join(cfg.outputFolder, base + '.mp4')
        if (existsSync(outPath)) {
          console.log(`[autoMerge] 输出已存在，跳过: ${base}.mp4`)
          continue
        }
        const filePaths = f.files.map((x) => x.path)
        try {
          console.log(`[autoMerge] 正在合并: ${base}`)
          const outcome = normalizeOutcome(
            await mergeVideos(filePaths, outPath, () => { /* 定时任务不对外上报进度 */ }, `auto-${Date.now()}`),
            filePaths
          )
          if (isFullMergeComplete(outcome, filePaths.length)) {
            deps.recordMergedSessionFromPaths(filePaths)
            mergedPaths.push(outPath)
            console.log(`[autoMerge] 合并完成: ${base}`)
          } else {
            // 漏段半成品：不记整场、不自动投稿，留人工检查
            console.warn(`[autoMerge] 合并有 ${outcome.skippedFiles.length} 个分段被跳过，记为部分完成且不自动投稿: ${base}`)
          }
        } catch (e) {
          console.error(`[autoMerge] 合并失败: ${base} -`, getErrorMessage(e, String(e)))
        }
      }
    } finally {
      setIsMerging(false)
      mergeLockOwned = false
    }

    if (!mergedPaths.length) {
      console.log('[autoMerge] 本次没有产出可自动投稿的新文件')
      return true
    }
    console.log(`[autoMerge] 本次合并完成 ${mergedPaths.length} 个文件`)

    const plan = computePostMergePlan({
      context: 'autoMerge',
      uploadEngine: cfg.uploadEngine === 'cdp' ? 'cdp' : 'extension',
      autoMergeUpload: cfg.autoMergeUpload,
    })
    if (plan.mode !== 'none') {
      try {
        const res = await deps.uploadMergedFiles(mergedPaths)
        if (res && res.ok === false) {
          console.error(`[autoMerge] 自动投稿未完成：${res.error || '部分投稿失败'}`)
        } else if (cfg.uploadEngine === 'cdp') {
          console.log('[autoMerge] CDP 自动投稿流程已完成')
        } else {
          console.log('[autoMerge] 已打开投稿页，等待插件自动上传')
        }
      } catch (e) {
        console.error('[autoMerge] 自动投稿失败:', getErrorMessage(e, String(e)))
      }
    } else {
      console.log('[autoMerge] 未开启自动投稿，仅完成合并')
    }
    return true
  } catch (e) {
    console.error('[autoMerge] 定时合并流程异常:', getErrorMessage(e, String(e)))
    return false
  } finally {
    if (mergeLockOwned) setIsMerging(false)
    autoMergeInFlight = false
  }
}

/**
 * 启动定时合并调度：每 30 秒检查一次。到达设定 HH:mm 且今天尚未完整跑过时执行；
 * 忙碌/异常导致未跑成时不记完成日期，下一 tick 自动重试；支持关机错过时间后当天补跑。
 */
export function shouldTriggerAutoMerge(now: Date, targetTime: string, lastRunDate: string | undefined): boolean {
  const pad = (n: number) => String(n).padStart(2, '0')
  const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`
  return hhmm >= targetTime && lastRunDate !== localDateStr(now)
}

export function startAutoMergeTimer(deps: AutoMergeDeps): void {
  if (autoMergeTimer) return
  const tick = async (): Promise<void> => {
    if (autoMergeInFlight) return
    try {
      const cfg = loadConfig()
      if (!cfg.autoMergeEnabled) return
      const now = new Date()
      const today = localDateStr(now)
      const doneDate = cfg.autoMergeLastRunDate || memoryLastRunDate
      if (!shouldTriggerAutoMerge(now, cfg.autoMergeTime || '03:00', doneDate)) return

      const completed = await runAutoMerge(deps)
      if (completed) {
        memoryLastRunDate = today
        deps.saveLastRunDate?.(today)
      }
    } catch (e) {
      console.error('[autoMerge] 调度异常:', getErrorMessage(e, String(e)))
    }
  }
  autoMergeTimer = setInterval(() => { void tick() }, 30 * 1000)
  console.log('[autoMerge] 定时合并调度已启动（每 30 秒检查，支持漏跑补跑与忙碌重试）')
}

export function stopAutoMergeTimer(): void {
  if (autoMergeTimer) {
    clearInterval(autoMergeTimer)
    autoMergeTimer = null
  }
}
