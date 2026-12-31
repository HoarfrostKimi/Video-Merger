// mergeTasks.ts - 合并任务构建与结果汇总纯函数（从 Home.tsx 抽出便于单测与 AI 定位）

export interface MergeTaskSource {
  key: string
  folderName: string
  files: Array<{ path: string }>
}

export interface BuiltMergeTask {
  taskId: string
  filePaths: string[]
  outputPath: string
  folderName: string
}

export interface BatchItemResult {
  taskId: string
  folderName: string
  success: boolean
  error?: string
  warning?: string
  skippedCount?: number
}

export interface MergeFailureItem {
  key: string
  folderName: string
  error: string
}

export interface MergeSummary {
  successCount: number
  failCount: number
  partialCount: number
  totalCount: number
  failures: MergeFailureItem[]
  finishedAt: number
}

/** 按选中的分组 key 构建批量合并任务；分组已被删除时抛出明确错误（由调用方 finally 恢复状态） */
export function buildMergeTasks<T extends MergeTaskSource>(
  targetKeys: ReadonlyArray<unknown>,
  folders: T[],
  outputFolder: string,
  genFileName: (folder: T) => string
): BuiltMergeTask[] {
  return targetKeys.map((key) => {
    const folder = folders.find((f) => f.key === String(key))
    if (!folder) throw new Error(`找不到分组（可能已被外部修改，请重新扫描）: ${String(key)}`)
    const outputFileName = genFileName(folder)
    const outputPath = outputFolder.replace(/[\\/]$/, '') + '/' + outputFileName + '.mp4'
    return {
      taskId: folder.key,
      filePaths: folder.files.map((f) => f.path),
      outputPath,
      folderName: folder.folderName,
    }
  })
}

/** 找出输出目录里已经存在同名文件的待执行任务（用于合并前确认覆盖） */
export function findDuplicateOutputTasks(tasks: BuiltMergeTask[], existingFiles: Array<{ name: string }>): BuiltMergeTask[] {
  const existingNames = new Set(existingFiles.map((f) => f.name))
  return tasks.filter((t) => {
    const name = t.outputPath.split(/[\\/]/).pop() || ''
    return existingNames.has(name)
  })
}

/** 汇总并行进度：失败（负值）按 100 计入不拖住整体进度，最高显示 99.9 直到真实完成；无数据返回 null */
export function computeTotalProgress(progressMap: Record<string, number>): number | null {
  const values = Object.values(progressMap || {})
  if (!values.length) return null
  const total = values.reduce((sum, v) => sum + (v < 0 ? 100 : v), 0) / values.length
  return Math.min(99.9, total)
}

/** 汇总批量合并结果（纯函数，warning 文案统一收集返回由调用方弹提示，不直接调 UI message） */
export function summarizeBatchResults(
  totalTasks: number,
  results: BatchItemResult[],
  now: number = Date.now()
): { successCount: number; successKeys: string[]; partialCount: number; failures: MergeFailureItem[]; warnings: string[]; progressPercent: number; summary: MergeSummary } {
  let successCount = 0
  const successKeys: string[] = []
  const failures: MergeFailureItem[] = []
  const warnings: string[] = []
  let partialCount = 0

  for (const r of results) {
    if (r.success) {
      successCount++
      successKeys.push(r.taskId)
      if ((r.skippedCount ?? 0) > 0) partialCount++
      if (r.warning) warnings.push(r.warning)
    } else {
      failures.push({ key: r.taskId, folderName: r.folderName, error: r.error || '合并失败' })
    }
  }

  return {
    successCount,
    successKeys,
    partialCount,
    failures,
    warnings,
    progressPercent: totalTasks ? Math.round((successCount / totalTasks) * 100) : 100,
    summary: {
      successCount,
      failCount: failures.length,
      partialCount,
      totalCount: totalTasks,
      failures,
      finishedAt: now,
    },
  }
}
