// @vitest-environment jsdom
// 监控室弹幕纯逻辑 + 页面交互：弹幕槽在网格外独立区域、隐藏/显示不占位、单格底部无进度条/音量条
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import {
  DANMAKU_LANE_COUNT,
  DANMAKU_MAX_LENGTH,
  DANMAKU_MESSAGES_KEY,
  DANMAKU_VISIBLE_KEY,
  appendDanmakuMessage,
  danmakuDurationMs,
  defaultDanmakuMessages,
  isDanmakuLaneBusy,
  loadDanmakuMessages,
  loadDanmakuVisible,
  normalizeDanmakuText,
  pickDanmakuLane,
  pickNextDanmaku,
  saveDanmakuMessages,
  saveDanmakuVisible,
  type DanmakuStorageLike,
} from '../src/renderer/src/components/recording/monitorDanmaku'

vi.mock('../src/renderer/src/components/recording/livePlayer', () => ({
  startRoomLivePlayback: () => ({ destroy: () => undefined }),
}))

import MonitorWall from '../src/renderer/src/components/recording/MonitorWall'
import type { RecordingRoom } from '../src/renderer/src/components/recording/recordingApi'

function fakeStorage(): DanmakuStorageLike {
  const map: Record<string, string> = Object.create(null)
  return {
    getItem: (key) => (Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null),
    setItem: (key, value) => {
      map[key] = value
    },
  }
}

describe('monitorDanmaku 纯逻辑', () => {
  it('规范化弹幕文本：压缩空白、去首尾、截断到最大长度，非字符串返回空', () => {
    expect(normalizeDanmakuText('  你好   世界  ')).toBe('你好 世界')
    expect(normalizeDanmakuText('x'.repeat(80))).toHaveLength(DANMAKU_MAX_LENGTH)
    expect(normalizeDanmakuText(null)).toBe('')
    expect(normalizeDanmakuText(123)).toBe('')
  })

  it('显示开关默认显示，可持久化隐藏并正确读回', () => {
    const storage = fakeStorage()
    expect(loadDanmakuVisible(storage)).toBe(true)
    saveDanmakuVisible(false, storage)
    expect(storage.getItem(DANMAKU_VISIBLE_KEY)).toBe('0')
    expect(loadDanmakuVisible(storage)).toBe(false)
    saveDanmakuVisible(true, storage)
    expect(loadDanmakuVisible(storage)).toBe(true)
  })

  it('弹幕池缺失或损坏时回退默认弹幕，保存时清洗并截断', () => {
    const storage = fakeStorage()
    expect(loadDanmakuMessages(storage)).toEqual(defaultDanmakuMessages())
    storage.setItem(DANMAKU_MESSAGES_KEY, '{broken')
    expect(loadDanmakuMessages(storage)).toEqual(defaultDanmakuMessages())

    saveDanmakuMessages(['  第一条  ', '', '第二条'], storage)
    expect(loadDanmakuMessages(storage)).toEqual(['第一条', '第二条'])

    const many = Array.from({ length: 60 }, (_, i) => `弹幕${i}`)
    saveDanmakuMessages(many, storage)
    const loaded = loadDanmakuMessages(storage)
    expect(loaded).toHaveLength(40)
    expect(loaded[0]).toBe('弹幕20')
    expect(loaded[39]).toBe('弹幕59')
  })

  it('追加弹幕会忽略空文本，并对超长池截断', () => {
    expect(appendDanmakuMessage(['a'], '   ')).toEqual(['a'])
    expect(appendDanmakuMessage(['a'], '  b  ')).toEqual(['a', 'b'])
  })

  it('轮播游标按模循环并给出下一条', () => {
    expect(pickNextDanmaku([], 0)).toBeNull()
    expect(pickNextDanmaku(['a', 'b'], 0)).toEqual({ text: 'a', nextCursor: 1 })
    expect(pickNextDanmaku(['a', 'b'], 2)).toEqual({ text: 'a', nextCursor: 1 })
    expect(pickNextDanmaku(['a', 'b'], 1)).toEqual({ text: 'b', nextCursor: 0 })
  })

  it('滚动时长随文本长度增加且夹在 8s~16s', () => {
    expect(danmakuDurationMs('短')).toBeGreaterThanOrEqual(8000)
    expect(danmakuDurationMs('这是一条比较长的弹幕内容测试文本')).toBeGreaterThan(danmakuDurationMs('短'))
    // 文本按最大长度截断（30 字）后时长封顶 8000 + 30*220 = 14600ms
    expect(danmakuDurationMs('长'.repeat(100))).toBe(14600)
  })

  it('轨道占用：同一轨道前 45% 时间内视为忙碌，空闲轨道优先分配', () => {
    const now = 10_000
    const active = [{ lane: 0, startedAt: 9_000, durationMs: 10_000 }]
    expect(isDanmakuLaneBusy(active, 0, now)).toBe(true)
    expect(isDanmakuLaneBusy(active, 1, now)).toBe(false)
    expect(pickDanmakuLane(active, now, DANMAKU_LANE_COUNT)).toBe(1)
    // 45% 之后同轨道可继续发下一条
    expect(pickDanmakuLane(active, 9_000 + 5_000, DANMAKU_LANE_COUNT)).toBe(0)
    // 全部轨道占用时跳过本拍
    const allBusy = [
      { lane: 0, startedAt: 9_800, durationMs: 10_000 },
      { lane: 1, startedAt: 9_800, durationMs: 10_000 },
    ]
    expect(pickDanmakuLane(allBusy, now, DANMAKU_LANE_COUNT)).toBeNull()
  })
})

const liveRoom: RecordingRoom = {
  id: 'r1',
  name: '测试主播',
  owner: '测试主播',
  platform: 'bilibili',
  living: true,
  autoCheck: true,
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('MonitorWall 弹幕与底部控件', () => {
  it('弹幕默认显示在网格上方的独立区域，可从右向左滚动并隐藏/显示（隐藏后不占位）', async () => {
    const { container } = render(<MonitorWall baseUrl="http://127.0.0.1:43123" rooms={[]} loading={false} />)

    const danmaku = screen.getByTestId('monitor-danmaku')
    const topbar = container.querySelector('.vm-mw-topbar')
    const grid = container.querySelector('.vm-mw-grid')
    expect(topbar?.contains(danmaku)).toBe(true)
    // 弹幕槽位于网格之外，不会覆盖监控画面
    expect(grid?.contains(danmaku)).toBe(false)

    // 自动轮播：默认弹幕进入独立轨道，带滚动动画样式类
    const flying = await screen.findByText('欢迎来到监控室', {}, { timeout: 1500 })
    expect(flying.className).toContain('vm-mw-danmaku-item')

    // 隐藏弹幕：弹幕区域整体移除，不留占位元素；按钮文案与本地偏好同步
    fireEvent.click(screen.getByRole('button', { name: /隐藏弹幕/ }))
    expect(screen.queryByTestId('monitor-danmaku')).toBeNull()
    expect(window.localStorage.getItem(DANMAKU_VISIBLE_KEY)).toBe('0')
    const showBtn = screen.getByRole('button', { name: /显示弹幕/ })

    fireEvent.click(showBtn)
    expect(screen.getByTestId('monitor-danmaku')).toBeTruthy()
    expect(window.localStorage.getItem(DANMAKU_VISIBLE_KEY)).toBe('1')
  })

  it('支持在弹幕槽发送本地弹幕，发送后立即飘出并写入本地存储', async () => {
    render(<MonitorWall baseUrl="http://127.0.0.1:43123" rooms={[]} loading={false} />)

    const input = screen.getByPlaceholderText('发条弹幕…') as HTMLInputElement
    fireEvent.change(input, { target: { value: '  测试弹幕  来袭 ' } })
    fireEvent.click(screen.getByLabelText('发送弹幕'))

    expect(await screen.findByText('测试弹幕 来袭')).toBeTruthy()
    expect(input.value).toBe('')
    await waitFor(() => {
      const saved = JSON.parse(window.localStorage.getItem(DANMAKU_MESSAGES_KEY) || '[]') as string[]
      expect(saved).toContain('测试弹幕 来袭')
    })
  })

  it('监控格子底部只有紧凑按钮控件，不存在进度条/音量条等 range 占位元素', () => {
    window.localStorage.setItem(
      'vm-rec-monitor-wall-v2',
      JSON.stringify({ layout: 2, items: [{ roomId: 'r1', colSpan: 1, rowSpan: 1 }] }),
    )
    const { container } = render(
      <MonitorWall baseUrl="http://127.0.0.1:43123" rooms={[liveRoom]} loading={false} />,
    )

    const controls = container.querySelector('.vm-mw-controls')
    expect(controls).toBeTruthy()
    expect(controls?.querySelector('input[type="range"]')).toBeNull()
    expect(container.querySelector('.vm-mw-volume')).toBeNull()
    expect(container.querySelector('input[type="range"]')).toBeNull()
    expect(container.querySelector('.vm-mw-progress')).toBeNull()
  })
})
