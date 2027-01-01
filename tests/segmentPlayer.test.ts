// @vitest-environment jsdom
// 分段秒开播放器纯逻辑：章节时间轴、时间定位、进度记忆与时钟格式化
import { describe, it, expect, beforeEach } from 'vitest'
import {
  absoluteTime,
  buildChapters,
  clearVodProgress,
  formatClock,
  locateTime,
  readVodProgress,
  saveVodProgress,
} from '../src/renderer/src/components/recording/segmentPlayer'
import type { RecordingSegment } from '../src/renderer/src/components/recording/recordingApi'

const segments: RecordingSegment[] = [
  { index: 0, name: 'a.flv', url: '/media/raw/s1?file=0', container: 'flv', size: 1000, durationSec: 90 },
  { index: 1, name: 'b.flv', url: '/media/raw/s1?file=1', container: 'flv', size: 2000, durationSec: 120 },
  { index: 2, name: 'c.flv', url: '/media/raw/s1?file=2', container: 'flv', size: 3000, durationSec: 60 },
]

beforeEach(() => {
  window.localStorage.clear()
})

describe('分段章节时间轴', () => {
  it('按累计时长计算每段起点与终点', () => {
    const chapters = buildChapters(segments)
    expect(chapters.map((c) => c.startSec)).toEqual([0, 90, 210])
    expect(chapters.map((c) => c.endSec)).toEqual([90, 210, 270])
  })

  it('缺失时长时按已知段平均码率估算，不产生 NaN', () => {
    const chapters = buildChapters([
      segments[0],
      { ...segments[1], durationSec: null },
    ])
    expect(chapters[1].durationSec).toBeGreaterThan(0)
    expect(chapters[1].startSec).toBe(90)
  })

  it('绝对秒定位到正确分段与段内偏移', () => {
    const chapters = buildChapters(segments)
    expect(locateTime(chapters, 45)).toEqual({ index: 0, offsetSec: 45 })
    expect(locateTime(chapters, 95)).toEqual({ index: 1, offsetSec: 5 })
    expect(locateTime(chapters, 300)).toEqual({ index: 2, offsetSec: 59.9 })
    expect(absoluteTime(chapters, 1, 5)).toBe(95)
  })
})

describe('进度记忆与格式化', () => {
  it('保存后可读回，接近结尾或超过 24 小时不恢复', () => {
    expect(readVodProgress('s1')).toBe(0)
    saveVodProgress('s1', 96, 270)
    expect(readVodProgress('s1')).toBe(96)
    saveVodProgress('s1', 269, 270)
    expect(readVodProgress('s1')).toBe(0)
    saveVodProgress('s1', 30, 270)
    const raw = JSON.parse(window.localStorage.getItem('vm-rec-vod-progress') || '{}')
    raw.s1.at = Date.now() - 25 * 3600 * 1000
    window.localStorage.setItem('vm-rec-vod-progress', JSON.stringify(raw))
    expect(readVodProgress('s1')).toBe(0)
    clearVodProgress('s1')
    expect(readVodProgress('s1')).toBe(0)
  })

  it('formatClock 处理分钟与小时', () => {
    expect(formatClock(65)).toBe('01:05')
    expect(formatClock(3661)).toBe('1:01:01')
    expect(formatClock(-1)).toBe('00:00')
  })
})
