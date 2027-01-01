// roomsModel.ts - 直播间列表筛选、开播/监控优先排序与分类计数的纯函数（从 RoomsPanel 抽出便于单测）
import type { RecordingRoom } from './recordingApi'

export type RoomFilter = 'all' | 'recording' | 'living' | 'off'

export function filterRooms(rooms: RecordingRoom[], filter: RoomFilter, query: string): RecordingRoom[] {
  const q = query.trim().toLowerCase()
  const matched = rooms.filter((room) => {
    if (filter === 'recording' && !room.recording) return false
    if (filter === 'living' && !room.living) return false
    if (filter === 'off' && (room.autoCheck || room.recording)) return false
    if (!q) return true
    return [room.name, room.owner, room.title, room.remarks, room.platform, room.channelId]
      .some((v) => String(v || '').toLowerCase().includes(q))
  })
  return sortRooms(matched)
}

/** 房间展示分组：录制中 → 直播中 → 监控中（未开播）→ 未监控 */
export function roomSortRank(room: RecordingRoom): number {
  if (room.recording) return 0
  if (room.living) return 1
  return room.autoCheck ? 2 : 3
}

/** 按开播优先、监控优先排序；同组保持后端原顺序（稳定排序） */
export function sortRooms(rooms: RecordingRoom[]): RecordingRoom[] {
  return rooms
    .map((room, index) => ({ room, index }))
    .sort((a, b) => roomSortRank(a.room) - roomSortRank(b.room) || a.index - b.index)
    .map((item) => item.room)
}

export function countRooms(rooms: RecordingRoom[]): Record<RoomFilter, number> {
  return {
    all: rooms.length,
    recording: rooms.filter((r) => r.recording).length,
    living: rooms.filter((r) => r.living).length,
    off: rooms.filter((r) => !r.autoCheck && !r.recording).length,
  }
}
