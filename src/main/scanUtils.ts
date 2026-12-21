// scanUtils.ts - 扫描结果合并工具
// 「双输入目录扫描后按 key 合并分组」原先在 scan:flvFiles、/api/scan、/api/merge、
// /api/merge/batch 四处各写一份（其中批量合并后的重扫还漏了第二目录）。统一到这里。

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

/**
 * 合并多份扫描结果的分组：同 key（同场次）合并计数/大小/文件列表，
 * startTimestamp 取最早、lastTimestamp 取最晚；不同 key 原样保留。
 * 不修改入参：合并时克隆首个分组并复制 files 数组。
 */
export function mergeScanGroups(lists: ScanGroup[][]): ScanGroup[] {
  const merged = new Map<string, ScanGroup>()
  for (const list of lists) {
    for (const g of list) {
      const existing = merged.get(g.key)
      if (existing) {
        existing.fileCount += g.fileCount
        existing.totalSize += g.totalSize
        existing.files.push(...g.files)
        existing.startTimestamp = Math.min(existing.startTimestamp, g.startTimestamp)
        existing.lastTimestamp = Math.max(existing.lastTimestamp, g.lastTimestamp)
      } else {
        merged.set(g.key, { ...g, files: [...g.files] })
      }
    }
  }
  return Array.from(merged.values())
}