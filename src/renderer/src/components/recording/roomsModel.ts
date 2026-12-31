// roomsModel.ts - 直播间列表筛选与分类计数的纯函数（从 RoomsPanel 抽出便于单测）
import type { RecordingRoom } from './recordingApi'

export type RoomFilter = 'all' | 'recording' | 'living' | 'off'

export function filterRooms(rooms: RecordingRoom[], filter: RoomFilter, query: string): RecordingRoom[] {
  const q = query.trim().toLowerCase()
  return rooms.filter((room) => {
    if (filter === 'recording' && !room.recording) return false
    if (filter === 'living' && !room.living) return false
    if (filter === 'off' && (room.autoCheck || room.recording)) return false
    if (!q) return true
    return [room.name, room.owner, room.title, room.remarks, room.platform, room.channelId]
      .some((v) => String(v || '').toLowerCase().includes(q))
  })
}

export function countRooms(rooms: RecordingRoom[]): Record<RoomFilter, number> {
  return {
    all: rooms.length,
    recording: rooms.filter((r) => r.recording).length,
    living: rooms.filter((r) => r.living).length,
    off: rooms.filter((r) => !r.autoCheck && !r.recording).length,
  }
}
