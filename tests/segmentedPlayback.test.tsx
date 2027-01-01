// @vitest-environment jsdom
// 分段秒开与列表静默刷新回归：点卡片优先走 /segments 而不排队整场转封装；加载更多后静默轮询不缩水
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import type { RecordingVideo } from '../src/renderer/src/components/recording/recordingApi'

vi.mock('../src/renderer/src/components/recording/VideoPreviewPlayer', () => ({
  __esModule: true,
  default: (props: { title: string; url?: string | null; playlist?: { segments: unknown[] } | null; onClose: () => void }) => (
    <div data-testid="preview-dock" data-url={props.url || ''} data-segments={props.playlist ? String(props.playlist.segments.length) : '0'}>
      <span>{props.title}</span>
      <button type="button" onClick={props.onClose}>关闭预览</button>
    </div>
  ),
}))

import VideosPanel from '../src/renderer/src/components/recording/VideosPanel'

interface ApiRequest {
  method?: string
  path: string
}

const videos: RecordingVideo[] = Array.from({ length: 70 }, (_, i) => ({
  id: `v${i + 1}`,
  owner: '主播A',
  title: `场次${i + 1}`,
  kind: 'record',
  fileCount: 2,
  totalSize: 2048,
  durationSec: 3600,
  startMs: 1_700_000_000_000 + i * 1000,
}))

let requests: ApiRequest[] = []
const requestRecordingApi = vi.fn()

beforeEach(() => {
  requests = []
  requestRecordingApi.mockReset()
  requestRecordingApi.mockImplementation(async (p: ApiRequest) => {
    requests.push(p)
    if (p.path.startsWith('/api/videos?')) {
      const u = new URL(`http://127.0.0.1${p.path}`)
      const offset = Number(u.searchParams.get('offset') || 0)
      const limit = Number(u.searchParams.get('limit') || 60)
      return {
        ok: true,
        status: 200,
        data: {
          list: videos.slice(offset, offset + limit),
          owners: [{ owner: '主播A', sessions: videos.length, size: 100000, latest: 1_700_000_000_000 }],
          stats: { totalSize: 100000 },
          total: videos.length,
          offset,
          limit,
        },
      }
    }
    if (p.path === '/api/videos/v1/segments') {
      return {
        ok: true,
        status: 200,
        data: {
          mode: 'segments',
          id: 'v1',
          totalSec: 150,
          durationKnown: true,
          segments: [
            { index: 0, name: 'a.flv', url: '/media/raw/v1?file=0', container: 'flv', size: 1000, durationSec: 90 },
            { index: 1, name: 'b.flv', url: '/media/raw/v1?file=1', container: 'flv', size: 2000, durationSec: 60 },
          ],
        },
      }
    }
    return { ok: true, status: 200, data: {} }
  })
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { requestRecordingApi }
})

afterEach(() => cleanup())

describe('录像回放分段秒开', () => {
  it('点击卡片直接请求分段清单、不触发整场转封装接口', async () => {
    render(<VideosPanel baseUrl="http://127.0.0.1:43123" rooms={[]} ownerPreset={null} />)
    fireEvent.click(await screen.findByText('场次1'))
    const dock = await screen.findByTestId('preview-dock')
    await waitFor(() => expect(dock.getAttribute('data-segments')).toBe('2'))
    expect(requests.some((r) => r.path === '/api/videos/v1/segments')).toBe(true)
    expect(requests.some((r) => r.path === '/api/videos/v1/play')).toBe(false)
  })

  it('静默轮询按已加载条数补齐，不会把「加载更多」后的列表砍回 60 条', async () => {
    vi.useFakeTimers()
    try {
      render(<VideosPanel baseUrl="http://127.0.0.1:43123" rooms={[]} ownerPreset={null} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(400) })
      const more = screen.getByRole('button', { name: /加载更多/ })
      await act(async () => { fireEvent.click(more); await vi.advanceTimersByTimeAsync(50) })
      expect(screen.getByText('场次70')).toBeTruthy()

      // 8 秒后的静默刷新不应把已加载的 70 条砍回 60 条
      await act(async () => { await vi.advanceTimersByTimeAsync(8100) })
      expect(screen.getByText('场次70')).toBeTruthy()
      const videoQueries = requests.filter((r) => r.path.startsWith('/api/videos?'))
      expect(videoQueries.some((r) => r.path.includes('limit=70'))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
