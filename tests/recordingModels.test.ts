import { describe, it, expect } from 'vitest'
import type { RecordingOwnerSummary, RecordingRoom, RecordingVideo } from '../src/renderer/src/components/recording/recordingApi'
import { buildOwnerDirectory, groupVideosByOwner } from '../src/renderer/src/components/recording/videoLibraryModel'
import { countRooms, filterRooms, roomSortRank, sortRooms } from '../src/renderer/src/components/recording/roomsModel'

function video(partial: Partial<RecordingVideo> & { id: string; owner: string }): RecordingVideo {
  return { title: '', kind: 'record', fileCount: 1, totalSize: 0, ...partial }
}

function room(partial: Partial<RecordingRoom> & { id: string; name: string }): RecordingRoom {
  return { ...partial }
}

describe('buildOwnerDirectory：主播目录（后端全库摘要优先，缺失者按已加载片段补算）', () => {
  it('后端摘要里已有的主播沿用全库口径，不被已加载片段的统计重复累加', () => {
    const owners: RecordingOwnerSummary[] = [{ owner: 'A', platform: 'bilibili', sessions: 3, size: 3000, recording: false, latest: 9000 }]
    const videos = [video({ id: 'v1', owner: 'A', totalSize: 999, startMs: 99999 })]
    const dir = buildOwnerDirectory(owners, videos)
    expect(dir).toHaveLength(1)
    expect(dir[0]).toMatchObject({ owner: 'A', platform: 'bilibili', sessions: 3, size: 3000, recording: false, latest: 9000 })
  })

  it('只出现在已加载片段里的主播（如合并成品）按片段推导场次/大小/录制中/最近时间', () => {
    const videos = [
      video({ id: 'v1', owner: '合并成品', totalSize: 100, startMs: 1000 }),
      video({ id: 'v2', owner: '合并成品', totalSize: 50, startMs: 3000, recording: true }),
    ]
    const dir = buildOwnerDirectory([], videos)
    expect(dir).toEqual([{ owner: '合并成品', platform: undefined, sessions: 2, size: 150, recording: true, latest: 3000 }])
  })

  it('跳过空 owner，并按最近开录时间倒序排列', () => {
    const owners: RecordingOwnerSummary[] = [
      { owner: '', sessions: 1, latest: 99999 },
      { owner: '旧主', sessions: 1, latest: 100 },
      { owner: '新主', sessions: 1, latest: 500 },
    ]
    const dir = buildOwnerDirectory(owners, [video({ id: 'v1', owner: '', totalSize: 10, startMs: 1 })])
    expect(dir.map((o) => o.owner)).toEqual(['新主', '旧主'])
  })
})

describe('groupVideosByOwner：「全部主播」视图按已加载片段分组', () => {
  it('按 owner 分组、缺 owner 归入「未分类」、挂上目录摘要并按最近时间倒序', () => {
    const dir: RecordingOwnerSummary[] = [
      { owner: 'A', latest: 500 },
      { owner: '未分类', latest: 100 },
    ]
    const videos = [
      video({ id: 'v1', owner: 'B', startMs: 1 }),
      video({ id: 'v2', owner: 'A', startMs: 300 }),
      video({ id: 'v3', owner: 'A', startMs: 400 }),
      video({ id: 'v4', owner: '', startMs: 50 }),
    ]
    const groups = groupVideosByOwner(videos, dir)
    expect(groups.map((g) => g.owner)).toEqual(['A', '未分类', 'B'])
    expect(groups[0].list.map((v) => v.id)).toEqual(['v2', 'v3'])
    expect(groups[0].summary).toEqual({ owner: 'A', latest: 500 })
    expect(groups[1].list.map((v) => v.id)).toEqual(['v4'])
    expect(groups[2].summary).toBeUndefined()
  })
})

describe('roomsModel：直播间筛选与分类计数', () => {
  const rooms: RecordingRoom[] = [
    room({ id: '1', name: '小明', owner: '小明', title: '晚间电台', platform: 'bilibili', channelId: '1001', living: true, recording: true, autoCheck: true }),
    room({ id: '2', name: '小红', owner: '小红', title: '学习直播', remarks: '备考', platform: 'douyin', channelId: '2002', living: false, recording: false, autoCheck: true }),
    room({ id: '3', name: '小刚', owner: '小刚', platform: 'bilibili', living: false, recording: false, autoCheck: false }),
  ]

  it('全部筛选返回所有房间', () => {
    expect(filterRooms(rooms, 'all', '').map((r) => r.id)).toEqual(['1', '2', '3'])
  })

  it('录制中 / 直播中 / 未监控按开关状态过滤（未监控 = 未 autoCheck 且未录制）', () => {
    expect(filterRooms(rooms, 'recording', '').map((r) => r.id)).toEqual(['1'])
    expect(filterRooms(rooms, 'living', '').map((r) => r.id)).toEqual(['1'])
    expect(filterRooms(rooms, 'off', '').map((r) => r.id)).toEqual(['3'])
  })

  it('关键词不区分大小写、去首尾空白，可匹配名称/主播/标题/备注/平台/房间号，并与筛选叠加', () => {
    expect(filterRooms(rooms, 'all', '  备考 ').map((r) => r.id)).toEqual(['2'])
    expect(filterRooms(rooms, 'all', 'DOUYIN').map((r) => r.id)).toEqual(['2'])
    expect(filterRooms(rooms, 'all', '2002').map((r) => r.id)).toEqual(['2'])
    expect(filterRooms(rooms, 'all', 'bilibili').map((r) => r.id)).toEqual(['1', '3'])
    expect(filterRooms(rooms, 'off', 'bilibili').map((r) => r.id)).toEqual(['3'])
    expect(filterRooms(rooms, 'recording', '小红')).toEqual([])
  })

  it('排序：开播优先（录制中→直播中），其次监控中，未监控排最后；同组保持原顺序', () => {
    const mixed: RecordingRoom[] = [
      room({ id: 'off-1', name: '未监控A', autoCheck: false }),
      room({ id: 'mon-1', name: '监控中A', autoCheck: true }),
      room({ id: 'live-1', name: '直播中A', living: true, autoCheck: true }),
      room({ id: 'mon-2', name: '监控中B', autoCheck: true }),
      room({ id: 'rec-1', name: '录制中A', living: true, recording: true, autoCheck: true }),
      room({ id: 'off-2', name: '未监控B', autoCheck: false }),
      room({ id: 'live-2', name: '直播中B', living: true, autoCheck: true }),
    ]
    expect(sortRooms(mixed).map((r) => r.id)).toEqual(['rec-1', 'live-1', 'live-2', 'mon-1', 'mon-2', 'off-1', 'off-2'])
    expect(filterRooms(mixed, 'all', '').map((r) => r.id)).toEqual(['rec-1', 'live-1', 'live-2', 'mon-1', 'mon-2', 'off-1', 'off-2'])
    // 过滤后仍保持同一排序规则
    expect(filterRooms(mixed, 'living', '').map((r) => r.id)).toEqual(['rec-1', 'live-1', 'live-2'])
    expect(filterRooms(mixed, 'off', '').map((r) => r.id)).toEqual(['off-1', 'off-2'])
    expect(roomSortRank(mixed[4])).toBe(0)
    expect(roomSortRank(mixed[2])).toBe(1)
    expect(roomSortRank(mixed[1])).toBe(2)
    expect(roomSortRank(mixed[0])).toBe(3)
  })

  it('countRooms 按四项口径计数', () => {
    expect(countRooms(rooms)).toEqual({ all: 3, recording: 1, living: 1, off: 1 })
    expect(countRooms([])).toEqual({ all: 0, recording: 0, living: 0, off: 0 })
  })
})
