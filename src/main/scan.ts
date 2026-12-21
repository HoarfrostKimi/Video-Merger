// scan.ts - 扫描输入目录中的直播分段并按「场次」分组
// 从 index.ts 拆出；供桌面端 IPC、手机端控制服务器、定时自动合并共享同一套扫描逻辑。

import { join, dirname, basename } from 'path'
import { readdir, stat } from 'fs/promises'
import { loadConfig } from './config'
import { hasMergedSessionForGroup, isSessionMerged, hasLegacyMergedVideo } from './mergedFiles'
import type { ScanGroup } from './scanUtils'

// 扫描结果缓存（避免排除/恢复分组时重复遍历文件夹）
const scanCache = new Map<string, { data: { rootPath: string; folders: ScanGroup[] }; timestamp: number }>()
const SCAN_CACHE_TTL = 10_000 // 10秒 TTL

/** 失效扫描缓存：合并/删除/清理等真正改变文件的事件后调用，避免读到陈旧列表 */
export function clearScanCache(): void {
  scanCache.clear()
}

// 支持的视频格式（不含 .ts：大航海直播会生成 TS 文件，合并会导致文件错误）
const VIDEO_EXTENSIONS = ['.flv', '.m4s', '.blv']

export function isVideoFile(fileName: string): boolean {
  const lower = fileName.toLowerCase()
  return VIDEO_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

export function stripVideoExtension(fileName: string): string {
  let name = fileName
  for (const ext of VIDEO_EXTENSIONS) {
    if (name.toLowerCase().endsWith(ext)) {
      name = name.slice(0, -ext.length)
      break
    }
  }
  return name
}

/** 取 _PART00X 的序号；无 PART 后缀的主文件返回 0，保证合并顺序为「主文件 → PART001 → PART002 …」 */
function getPartIndex(fileName: string): number {
  const m = fileName.match(/_PART(\d+)/i)
  return m ? parseInt(m[1], 10) : 0
}

// 扫描文件夹中的视频文件（按日期+标题分组判断是否为同一场直播）
export async function performScan(
  folderPath: string,
  maxIntervalHours: number = 2.5,
  outputFolder: string = '',
  bypassCache: boolean = false
): Promise<{ rootPath: string; folders: ScanGroup[] }> {
  // 检查扫描缓存
  if (!bypassCache) {
    const cacheKey = `${folderPath}|${maxIntervalHours}|${outputFolder}`
    const cached = scanCache.get(cacheKey)
    if (cached && Date.now() - cached.timestamp < SCAN_CACHE_TTL) {
      // 返回浅层克隆：调用方（IPC 双目录合并、controlServer）会往 files 数组 push，
      // 直接返回缓存对象会被原地污染，导致下次命中缓存时数据翻倍
      return {
        rootPath: cached.data.rootPath,
        folders: cached.data.folders.map((f) => ({ ...f, files: [...f.files] }))
      }
    }
  }

  interface FlvFile {
    name: string
    path: string
    size: number
    modifiedAt: string
    /** 文件最后写入时间（毫秒），用于判断是否仍在录制中 */
    mtimeMs: number
  }

  interface FileInfo extends FlvFile {
    date: string
    time: string
    title: string
    timestamp: number
  }

  const files: FileInfo[] = []

  const parseFileName = (fileName: string): { date: string; time: string; title: string } => {
    // 去掉 _PART00X 后缀，让同一场直播的 PART 文件和非 PART 文件归到同一组
    const nameWithoutExt = stripVideoExtension(fileName).replace(/_PART\d+$/i, '')
    const match = nameWithoutExt.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}-\d{2}-\d{2}-\d{3})\s*(.+)$/)
    if (match) {
      return {
        date: match[1],
        time: match[2],
        title: match[3].trim() || '未命名'
      }
    }
    return {
      date: '未知日期',
      time: '未知时间',
      title: nameWithoutExt.trim() || '未命名'
    }
  }

  // 先异步收集候选文件路径（readdir withFileTypes 自带类型，无需逐项 stat 判断目录），
  // 再用并发池批量 stat：串行逐项 await stat 在分段多时是纯等待，16 路并发可大幅缩短
  const candidatePaths: string[] = []
  const collectDir = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        await collectDir(fullPath)
      } else if (entry.isFile() && isVideoFile(entry.name)) {
        candidatePaths.push(fullPath)
      }
    }
  }
  await collectDir(folderPath)

  let statIndex = 0
  const statWorker = async (): Promise<void> => {
    while (statIndex < candidatePaths.length) {
      const fullPath = candidatePaths[statIndex++]
      const name = basename(fullPath)
      try {
        const s = await stat(fullPath)
        const { date, time, title } = parseFileName(name)
        const timeParts = time.split('-')
        const timestamp = timeParts.length >= 4
          ? new Date(`${date}T${timeParts[0]}:${timeParts[1]}:${timeParts[2]}`).getTime()
          : s.mtime.getTime()

        files.push({
          name,
          path: fullPath,
          size: s.size,
          modifiedAt: s.mtime.toISOString(),
          mtimeMs: s.mtimeMs,
          date,
          time,
          title,
          timestamp
        })
      } catch {
        // 跳过无法访问的文件
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(16, candidatePaths.length) }, () => statWorker())
  )

  // 同一时间戳下按 PART 序号排序，避免 readdir 顺序把 _PART001 排到主文件前面导致合并顺序错乱
  files.sort((a, b) => a.timestamp - b.timestamp || getPartIndex(a.name) - getPartIndex(b.name))

  const groups: Array<{
    key: string
    folderName: string
    folderPath: string
    fileCount: number
    totalSize: number
    files: FlvFile[]
    date: string
    title: string
    lastTimestamp: number
    /** 该场直播开始时间戳（组内最早分段文件时间），用于时间排序 */
    startTimestamp: number
  }> = []

  if (files.length > 0) {
    let currentGroup: {
      key: string
      folderName: string
      folderPath: string
      fileCount: number
      totalSize: number
      files: FlvFile[]
      date: string
      title: string
      lastTimestamp: number
      startTimestamp: number
    } | null = null

    const MAX_INTERVAL_MS = maxIntervalHours * 60 * 60 * 1000

    // key/folderName 带上该场开始时间，保证同一天多场直播互不混淆（key 唯一）
    const pad2 = (n: number): string => String(n).padStart(2, '0')
    const makeKey = (date: string, title: string, ts: number): string => {
      const d = new Date(ts)
      return `${date}_${title}_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
    }
    const makeFolderName = (date: string, title: string, ts: number): string => {
      const d = new Date(ts)
      return `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())} ${title}`
    }

    for (const file of files) {
      if (!currentGroup) {
        currentGroup = {
          key: makeKey(file.date, file.title, file.timestamp),
          folderName: makeFolderName(file.date, file.title, file.timestamp),
          folderPath: dirname(file.path),
          fileCount: 1,
          totalSize: file.size,
          files: [file],
          date: file.date,
          title: file.title,
          lastTimestamp: file.timestamp,
          startTimestamp: file.timestamp
        }
      } else {
        const interval = file.timestamp - currentGroup.lastTimestamp

        if (file.title === currentGroup.title && interval <= MAX_INTERVAL_MS) {
          // 和当前分组标题相同且间隔在阈值内，直接加入
          currentGroup.fileCount++
          currentGroup.totalSize += file.size
          currentGroup.files.push(file)
          currentGroup.lastTimestamp = file.timestamp
        } else {
          // 标题不同或间隔太大，先搜索所有已有分组看能否合并
          let matched = false
          for (const group of groups) {
            if (group.title === file.title) {
              const gap = file.timestamp - group.lastTimestamp
              if (gap <= MAX_INTERVAL_MS) {
                group.fileCount++
                group.totalSize += file.size
                group.files.push(file)
                group.lastTimestamp = file.timestamp
                matched = true
                break
              }
            }
          }
          if (!matched) {
            // 没有匹配的已有分组，先保存当前分组，再创建新分组
            groups.push(currentGroup)
            currentGroup = {
              key: makeKey(file.date, file.title, file.timestamp),
              folderName: makeFolderName(file.date, file.title, file.timestamp),
              folderPath: dirname(file.path),
              fileCount: 1,
              totalSize: file.size,
              files: [file],
              date: file.date,
              title: file.title,
              lastTimestamp: file.timestamp,
              startTimestamp: file.timestamp
            }
          }
        }
      }
    }

    if (currentGroup) {
      groups.push(currentGroup)
    }
  }

  // 按直播开始时间倒序（最新直播在前），同一天多场按开始时间细分先后
  groups.sort((a, b) => b.startTimestamp - a.startTimestamp)

  console.log(`[performScan] 共找到 ${files.length} 个文件，分成 ${groups.length} 组`)

  // 过滤掉「还在录制中」的直播：
  // 只有「含 PART 文件」且「组内最新文件在最近 RECORDING_IDLE_MS 内还在被写入」才算录制中；
  // 录制已结束（文件不再变化）的 PART 分段正常显示并可合并。
  const RECORDING_IDLE_MS = 10 * 60 * 1000 // 10 分钟无写入视为录制已结束
  const isRecording = (group: { files: FlvFile[] }): boolean => {
    const hasPartFile = group.files.some((f) => /_PART\d+/i.test(f.name))
    if (!hasPartFile) return false
    const now = Date.now()
    return group.files.some((f) => {
      const mtime = typeof f.mtimeMs === 'number' ? f.mtimeMs : Date.parse(f.modifiedAt)
      return Number.isFinite(mtime) && now - mtime < RECORDING_IDLE_MS
    })
  }
  const nonRecordingGroups = groups.filter((g) => !isRecording(g))
  if (nonRecordingGroups.length !== groups.length) {
    console.log(`[performScan] 隐藏 ${groups.length - nonRecordingGroups.length} 组仍在录制中的直播`)
  }

  // 过滤掉已经合并过的分组（输出文件夹中已有对应 MP4）
  // 方案 A：优先用「已合并场次清单」精确匹配（区分同一天的多场直播）；
  // 仅当该 (日期,标题) 从无记录时（升级前的旧数据），回退到旧的文件名粗匹配兜底。
  const collectMergedFiles = async (dir: string, result: Set<string>): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return // 目录不存在或不可读
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue // 跳过隐藏文件（含合并中的 .merge-tmp-*.mp4）
      if (entry.isFile()) {
        if (entry.name.toLowerCase().endsWith('.mp4')) result.add(entry.name)
      } else if (entry.isDirectory()) {
        await collectMergedFiles(join(dir, entry.name), result)
      }
    }
  }

  // 在输出文件夹中搜索已合并的 MP4（合并后的文件保存在输出文件夹，不是输入文件夹）
  const searchDir = outputFolder || folderPath
  const mergedFilesSet = new Set<string>()
  await collectMergedFiles(searchDir, mergedFilesSet)

  // 读取已合并场次清单（合并成功时写入）
  const mergedSessions = loadConfig().mergedSessions || []

  const filteredGroups = nonRecordingGroups.filter((group) => {
    if (hasMergedSessionForGroup(mergedSessions, group.date, group.title)) {
      // 该主播当天已有精确场次记录 → 按时间区间精确匹配，同一主播当天其他场次不被误伤
      const startTs = Math.min(...group.files.map((f) => (f as FileInfo).timestamp))
      const endTs = group.lastTimestamp
      return !isSessionMerged(mergedSessions, group.date, group.title, startTs, endTs)
    }
    // 升级前合并的旧数据（无场次记录）→ 保持旧行为兜底
    return !hasLegacyMergedVideo(group.date, group.title, mergedFilesSet)
  })

  // 写入扫描缓存
  const result = { rootPath: folderPath, folders: filteredGroups }
  scanCache.set(`${folderPath}|${maxIntervalHours}|${outputFolder}`, { data: result, timestamp: Date.now() })

  console.log(`[performScan] 过滤后剩余 ${filteredGroups.length} 组`)
  return result
}