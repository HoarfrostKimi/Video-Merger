// autoMerge.ts - 定时自动合并：扫描 → 合并昨天的待合并场次 → 按开关决定是否投稿
// 从 index.ts 拆出；与主流程相关的动作（记录场次、投稿）通过依赖注入。

import { join } from 'path'
import { existsSync } from 'fs'
import { loadConfig } from './config'
import { getIsMerging, setIsMerging } from './mergeState'
import { performScan } from './scan'
import { mergeScanGroups } from './scanUtils'
import { isSessionMerged } from './mergedFiles'
import { mergeVideos } from './ffmpeg'

export interface AutoMergeDeps {
  /** 合并成功后记录场次到 mergedSessions（实现与主流程共用） */
  recordMergedSessionFromPaths: (paths: string[]) => void
  /** 投稿（CDP 或插件流程，由主进程统一分派） */
  uploadMergedFiles: (filePaths: string[]) => Promise<{ fileUrls: string[] }>
}

/** 合并输出文件名（与渲染层 genMergeFileName 一致：标题_日期_时分秒） */
function genAutoMergeFileName(folder: { title: string; date: string; startTimestamp: number }): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const d = new Date(folder.startTimestamp || 0)
  const hhmmss = Number.isNaN(d.getTime())
    ? ''
    : `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  return `${folder.title}_${folder.date}${hhmmss ? '_' + hhmmss : ''}`
}

/**
 * 执行一次「定时自动合并」：扫描 → 合并所有待合并场次 → 按开关决定是否投稿。
 * 串行合并：定时任务多在夜间无人值守时跑，稳定优先。
 * 已合并过的场次（精确到时间区间）和用户排除的分组都会自动跳过。
 */
export async function runAutoMerge(deps: AutoMergeDeps): Promise<void> {
  const cfg = loadConfig()
  if (!cfg.autoMergeEnabled) return
  if (!cfg.inputFolder || !cfg.outputFolder) {
    console.log('[autoMerge] 未配置输入/输出文件夹，跳过')
    return
  }
  if (getIsMerging()) {
    console.log('[autoMerge] 当前正在合并，跳过本次')
    return
  }

  console.log('[autoMerge] ===== 开始定时合并 =====')
  const maxIntervalHours = cfg.maxIntervalHours || 2.5
  const scan = await performScan(cfg.inputFolder, maxIntervalHours, cfg.outputFolder, true)
  let folders = scan.folders
  // 第二目录（如 B 站录制）同样纳入自动合并，与手动扫描的 mergeScanGroups 规则一致
  if (cfg.inputFolder2 && cfg.inputFolder2 !== cfg.inputFolder) {
    const scan2 = await performScan(cfg.inputFolder2, maxIntervalHours, cfg.outputFolder, true)
    folders = mergeScanGroups([folders, scan2.folders])
  }
  const hidden = new Set(cfg.hiddenFolderKeys || [])
  const sessions = cfg.mergedSessions || []

  // 只合并「昨天」的场次：定时任务多在凌晨跑，今天还在录的分组不能动，
  // 更早的日期也不碰（可能是漏跑或用户特意保留的）
  const pad2 = (n: number) => String(n).padStart(2, '0')
  const nowD = new Date()
  nowD.setDate(nowD.getDate() - 1)
  const yesterday = `${nowD.getFullYear()}-${pad2(nowD.getMonth() + 1)}-${pad2(nowD.getDate())}`

  const pending = folders.filter((f) => {
    if (f.date !== yesterday) return false
    if (hidden.has(f.key) || hidden.has(`${f.date}_${f.title}`)) return false
    return !isSessionMerged(sessions, f.date, f.title, f.startTimestamp, f.lastTimestamp)
  })

  if (!pending.length) {
    console.log(`[autoMerge] 没有待合并的场次（仅处理昨天 ${yesterday}）`)
    return
  }
  console.log(`[autoMerge] 发现 ${pending.length} 个待合并场次（昨天 ${yesterday}）`)

  setIsMerging(true)
  const mergedPaths: string[] = []
  try {
    for (const f of pending) {
      const name = genAutoMergeFileName(f)
      const outPath = join(cfg.outputFolder, name + '.mp4')
      if (existsSync(outPath)) {
        console.log(`[autoMerge] 输出已存在，跳过: ${name}.mp4`)
        continue
      }
      const filePaths = f.files.map((x) => x.path)
      try {
        console.log(`[autoMerge] 正在合并: ${name}`)
        await mergeVideos(filePaths, outPath, () => { /* 定时任务不对外上报进度 */ })
        deps.recordMergedSessionFromPaths(filePaths)
        mergedPaths.push(outPath)
        console.log(`[autoMerge] 合并完成: ${name}`)
      } catch (e: any) {
        console.error(`[autoMerge] 合并失败: ${name} -`, e?.message || e)
      }
    }
  } finally {
    setIsMerging(false)
  }

  if (!mergedPaths.length) {
    console.log('[autoMerge] 本次没有产出新文件')
    return
  }
  console.log(`[autoMerge] 本次合并完成 ${mergedPaths.length} 个文件`)

  if (cfg.autoMergeUpload) {
    try {
      await deps.uploadMergedFiles(mergedPaths)
      console.log('[autoMerge] 已打开投稿页，等待插件自动上传')
    } catch (e: any) {
      console.error('[autoMerge] 打开投稿页失败:', e?.message || e)
    }
  } else {
    console.log('[autoMerge] 未开启自动投稿，仅完成合并')
  }
}

/** 已执行过的定时槽位，防止同一时间点重复触发 */
let lastAutoMergeSlot = ''
let autoMergeTimer: NodeJS.Timeout | null = null

/**
 * 启动定时合并调度：每 30 秒检查一次是否到达设定时间。
 * 30 秒而非 60 秒，避免整分钟边界抖动导致错过；用槽位去重保证同一分钟只跑一次。
 * 开关在每次 tick 时读取：设置里打开后无需重启即生效。
 */
export function startAutoMergeTimer(deps: AutoMergeDeps): void {
  if (autoMergeTimer) return
  const tick = async (): Promise<void> => {
    try {
      const cfg = loadConfig()
      if (!cfg.autoMergeEnabled) return
      const now = new Date()
      const pad = (n: number) => String(n).padStart(2, '0')
      const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`
      if ((cfg.autoMergeTime || '03:00') !== hhmm) return
      const slot = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${hhmm}`
      if (lastAutoMergeSlot === slot) return
      lastAutoMergeSlot = slot
      await runAutoMerge(deps)
    } catch (e: any) {
      console.error('[autoMerge] 调度异常:', e?.message || e)
    }
  }
  autoMergeTimer = setInterval(() => { void tick() }, 30 * 1000)
  console.log('[autoMerge] 定时合并调度已启动（每 30 秒检查一次）')
}

export function stopAutoMergeTimer(): void {
  if (autoMergeTimer) {
    clearInterval(autoMergeTimer)
    autoMergeTimer = null
  }
}