// scanUtils.ts - 扫描结果合并工具（按文件绝对路径去重，防止重叠/大小写不同目录重复计数）

export interface ScanFile {
  name: string
  path: string
  size: number
  modifiedAt: string
}

export interface ScanGroup {
  key: string
  folderName: string
  folderPath: string
  fileCount: number
  totalSize: number
  files: ScanFile[]
  date: string
  title: string
  lastTimestamp: number
  startTimestamp: number
}

export const RECORDING_IDLE_MS = 10 * 60 * 1000

/** 判断一组文件是否仍在录制中：任一文件近 10 分钟内有写入即算录制中，不要求含 _PART 后缀 */
export function isGroupRecording(
  files: Array<{ name: string; mtimeMs?: number; modifiedAt: string }>,
  now: number = Date.now()
): boolean {
  return files.some((f) => {
    const mtime = typeof f.mtimeMs === 'number' ? f.mtimeMs : Date.parse(f.modifiedAt)
    return Number.isFinite(mtime) && now - mtime < RECORDING_IDLE_MS
  })
}

/** 只有未跳过任何目标分段且实际参与数等于目标数时，才允许把整场记入 mergedSessions */
export function isFullMergeComplete(
  outcome: { skippedFiles: unknown[]; usedFiles: unknown[] },
  expectedCount: number
): boolean {
  return outcome.skippedFiles.length === 0 && outcome.usedFiles.length === expectedCount
}

function normFileKey(p: string): string {
  const n = (p || '').replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? n.toLowerCase() : n
}

/**
 * 合并多份扫描结果的分组：同 key 合并并按规范化文件路径去重；
 * fileCount / totalSize 以去重后的实际文件数组重算（保证与合并输入文件列表一致）；
 * startTimestamp 取最早、lastTimestamp 取最晚；不修改入参。
 */
export function mergeScanGroups(lists: ScanGroup[][]): ScanGroup[] {
  const merged = new Map<string, ScanGroup>()
  const seenPaths = new Map<string, Set<string>>()

  for (const list of lists) {
    for (const g of list) {
      const normFiles = g.files.map((f) => ({ ...f }))
      let target = merged.get(g.key)
      if (!target) {
        target = { ...g, files: [], fileCount: 0, totalSize: 0 }
        merged.set(g.key, target)
        seenPaths.set(g.key, new Set())
      } else {
        target.startTimestamp = Math.min(target.startTimestamp, g.startTimestamp)
        target.lastTimestamp = Math.max(target.lastTimestamp, g.lastTimestamp)
      }
      const seen = seenPaths.get(g.key)!
      for (const f of normFiles) {
        const k = normFileKey(f.path)
        if (seen.has(k)) continue
        seen.add(k)
        target.files.push(f)
      }
      target.fileCount = target.files.length
      target.totalSize = target.files.reduce((sum, f) => sum + (Number.isFinite(f.size) ? f.size : 0), 0)
    }
  }
  return Array.from(merged.values())
}
