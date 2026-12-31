// videoLibraryModel.ts - 录像回放「主播目录」与「全部主播」分组的纯计算（从 VideosPanel 抽出便于单测）
import type { RecordingOwnerSummary, RecordingVideo } from './recordingApi'

export interface OwnerGroup {
  owner: string
  list: RecordingVideo[]
  summary?: RecordingOwnerSummary
}

/**
 * 主播目录：以后端 owners 摘要（全库口径）为主；当前已加载片段里出现、但摘要未覆盖的 owner（如「合并成品」）
 * 才按已加载片段推导场次/大小/最近时间，避免把后端全库统计重复累加。
 */
export function buildOwnerDirectory(owners: RecordingOwnerSummary[], videos: RecordingVideo[]): RecordingOwnerSummary[] {
  const byKey = new Map<string, { summary: RecordingOwnerSummary; fromList: boolean }>()
  for (const o of owners) {
    if (!o || !o.owner) continue
    byKey.set(o.owner, { summary: { ...o }, fromList: false })
  }
  for (const v of videos) {
    if (!v.owner) continue
    if (!byKey.has(v.owner)) {
      byKey.set(v.owner, {
        summary: { owner: v.owner, platform: v.platform, sessions: 0, size: 0, recording: false, latest: null },
        fromList: true,
      })
    }
  }
  for (const v of videos) {
    const cur = byKey.get(v.owner)
    if (!cur || !cur.fromList) continue
    cur.summary.sessions = (cur.summary.sessions ?? 0) + 1
    cur.summary.size = (cur.summary.size ?? 0) + (v.totalSize || 0)
    cur.summary.recording = cur.summary.recording || !!v.recording
    const st = v.startMs
    if (st) cur.summary.latest = Math.max(cur.summary.latest ?? 0, st)
  }
  return Array.from(byKey.values())
    .map((x) => x.summary)
    .sort((a, b) => (b.latest ?? 0) - (a.latest ?? 0))
}

/** 「全部主播」视图下按已加载片段在客户端分组；后端分页按场次进行，分组内只包含已加载的片段 */
export function groupVideosByOwner(videos: RecordingVideo[], ownerDir: RecordingOwnerSummary[]): OwnerGroup[] {
  const map = new Map<string, RecordingVideo[]>()
  for (const v of videos) {
    const key = v.owner || '未分类'
    const list = map.get(key)
    if (list) list.push(v)
    else map.set(key, [v])
  }
  return Array.from(map.entries())
    .map(([ownerName, list]) => ({
      owner: ownerName,
      list,
      summary: ownerDir.find((o) => o.owner === ownerName),
    }))
    .sort((a, b) => (b.summary?.latest ?? 0) - (a.summary?.latest ?? 0))
}
