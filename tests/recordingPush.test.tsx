// @vitest-environment jsdom
// 渲染层接入主进程推送测试：VideosPanel 订阅 recording:updated，去抖后触发静默刷新，卸载时取消订阅
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import type { RecordingOwnerSummary, RecordingRoom, RecordingVideo } from '../src/renderer/src/components/recording/recordingApi'

vi.mock('../src/renderer/src/components/recording/VideoPreviewPlayer', () => ({
  default: () => <div data-testid="preview-dock" />,
}))

import VideosPanel from '../src/renderer/src/components/recording/VideosPanel'

interface ApiRequest {
  method?: string
  path: string
  body?: unknown
}

type PushEvent = { type: string; at: number }
type PushCallback = (event: PushEvent) => void

const videos: RecordingVideo[] = [
  { id: 'v1', owner: '主播A', title: '场次一', kind: 'record', platform: 'bilibili', recording: true, fileCount: 2, totalSize: 2048, durationSec: null, startMs: 1_700_000_000_000 },
]

const owners: RecordingOwnerSummary[] = [
  { owner: '主播A', platform: 'bilibili', sessions: 1, size: 2048, recording: true, latest: 1_700_000_000_000 },
]

const rooms: RecordingRoom[] = []

let requests: ApiRequest[] = []
let pushCallbacks: PushCallback[] = []
let unsubscribeSpy: ReturnType<typeof vi.fn<() => void>>

function mockApi(payload: ApiRequest): Promise<{ ok: boolean; status: number; data?: unknown }> {
  requests.push(payload)
  if (payload.path.startsWith('/api/videos?')) {
    return Promise.resolve({
      ok: true,
      status: 200,
      data: { list: videos, owners, stats: { totalSize: 2048 }, total: videos.length, offset: 0, limit: 60 },
    })
  }
  return Promise.resolve({ ok: true, status: 200, data: {} })
}

const requestRecordingApi = vi.fn(mockApi)

function emitPush(event: PushEvent): void {
  pushCallbacks.forEach((cb) => cb(event))
}

function videoRequestCount(): number {
  return requests.filter((r) => r.path.startsWith('/api/videos?')).length
}

beforeEach(() => {
  requests = []
  pushCallbacks = []
  requestRecordingApi.mockClear()
  unsubscribeSpy = vi.fn<() => void>()
  const onRecordingUpdated = vi.fn((callback: PushCallback) => {
    pushCallbacks.push(callback)
    return unsubscribeSpy
  })
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { requestRecordingApi, onRecordingUpdated }
  if (!window.matchMedia) {
    window.matchMedia = (() => ({
      matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia
  }
})

afterEach(() => cleanup())

describe('VideosPanel 推送刷新', () => {
  it('收到 data 推送后经 300ms 防抖静默刷新录像库', async () => {
    render(<VideosPanel baseUrl="http://127.0.0.1:43123" rooms={rooms} ownerPreset={null} />)
    await screen.findByText('场次一')
    await waitFor(() => expect(videoRequestCount()).toBe(1))
    expect(pushCallbacks.length).toBe(1)

    // 连续两次推送应合并为一次刷新，且不是立即请求（走防抖）
    emitPush({ type: 'data', at: Date.now() })
    emitPush({ type: 'data', at: Date.now() })
    expect(videoRequestCount()).toBe(1)

    await waitFor(() => expect(videoRequestCount()).toBe(2), { timeout: 1500 })
    // 已重新加载完成，且没有额外的重复请求
    expect(await screen.findByText('场次一')).toBeTruthy()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(videoRequestCount()).toBe(2)
  })

  it('无关类型的推送不会触发刷新；卸载后取消订阅', async () => {
    const { unmount } = render(<VideosPanel baseUrl="http://127.0.0.1:43123" rooms={rooms} ownerPreset={null} />)
    await screen.findByText('场次一')
    await waitFor(() => expect(videoRequestCount()).toBe(1))

    emitPush({ type: 'other', at: Date.now() })
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(videoRequestCount()).toBe(1)

    unmount()
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1)
  })
})
