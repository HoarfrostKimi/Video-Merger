// @vitest-environment jsdom
// 录播工作区真实交互测试：挂载 VideosPanel / RoomsPanel，验证「加载 → 筛选 → 点击卡片/按钮 → 发起对应 IPC 请求」的完整行为
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import type { RecordingOverview, RecordingOwnerSummary, RecordingRoom, RecordingVideo } from '../src/renderer/src/components/recording/recordingApi'

// 预览播放器依赖 hls.js / mpegts.js 与真实 <video> 媒体事件，这里只保留可断言的标题/地址外壳
vi.mock('../src/renderer/src/components/recording/VideoPreviewPlayer', () => ({
  default: (props: { title: string; url?: string | null; loadingText?: string; error?: string; onFatal?: (kind: string) => void }) => (
    <div data-testid="preview-dock" data-url={props.url || ''}>
      <span>{props.title}</span>
      {props.error ? <span>{props.error}</span> : null}
      <button type="button" onClick={() => props.onFatal?.('network')}>模拟播放失败</button>
    </div>
  ),
}))

import VideosPanel from '../src/renderer/src/components/recording/VideosPanel'
import RoomsPanel from '../src/renderer/src/components/recording/RoomsPanel'

interface ApiRequest {
  method?: string
  path: string
  body?: unknown
}

const videos: RecordingVideo[] = [
  { id: 'v1', owner: '主播A', title: '场次一', kind: 'record', platform: 'bilibili', recording: false, fileCount: 2, totalSize: 2048, durationSec: 3600, startMs: 1_700_000_000_000 },
  { id: 'v2', owner: '主播A', title: '合并成品一', kind: 'merged', platform: 'bilibili', recording: false, fileCount: 1, totalSize: 4096, durationSec: 1200, startMs: 1_700_000_100_000 },
  { id: 'v3', owner: '主播B', title: '场次二', kind: 'record', platform: 'douyin', recording: true, fileCount: 3, totalSize: 1024, durationSec: null, startMs: 1_700_000_200_000 },
]

const owners: RecordingOwnerSummary[] = [
  { owner: '主播A', platform: 'bilibili', sessions: 2, size: 6144, recording: false, latest: 1_700_000_100_000 },
  { owner: '主播B', platform: 'douyin', sessions: 1, size: 1024, recording: true, latest: 1_700_000_200_000 },
]

const rooms: RecordingRoom[] = [
  {
    id: 'r1', name: '小明', owner: '小明', title: '晚间电台', platform: 'bilibili', channelId: '1001',
    living: true, recording: true, autoCheck: true, recordTime: '00:12:34', recordSize: '25 MB', recordRate: '3500 kbps',
  },
  { id: 'r2', name: '小红', owner: '小红', title: '学习直播', remarks: '备考', platform: 'douyin', channelId: '2002', living: false, recording: false, autoCheck: true },
  { id: 'r3', name: '小刚', owner: '小刚', platform: 'bilibili', channelId: '3003', living: false, recording: false, autoCheck: false },
]

const overview: RecordingOverview = { rooms: { total: 3, living: 1, recording: 1, monitoring: 2 }, disk: { free: 10 * 1024 ** 3, total: 100 * 1024 ** 3, ok: true } }

let requests: ApiRequest[] = []

function mockApi(payload: ApiRequest): Promise<{ ok: boolean; status: number; data?: unknown }> {
  requests.push(payload)
  const { path, method } = payload
  if (path.startsWith('/api/videos?')) {
    const url = new URL(`http://127.0.0.1${path}`)
    let list = videos.slice()
    const owner = url.searchParams.get('owner')
    const q = url.searchParams.get('q')
    const kind = url.searchParams.get('kind')
    const recording = url.searchParams.get('recording')
    if (owner) list = list.filter((v) => v.owner === owner)
    if (q) list = list.filter((v) => v.title.includes(q))
    if (kind) list = list.filter((v) => v.kind === kind)
    if (recording === '1') list = list.filter((v) => v.recording)
    return Promise.resolve({
      ok: true,
      status: 200,
      data: { list, owners, stats: { totalSize: 7168 }, total: list.length, offset: 0, limit: 60 },
    })
  }
  if (path === '/api/videos/v1/play' || path === '/api/videos/v2/play') {
    return Promise.resolve({ ok: true, status: 200, data: { ready: true, url: `/media/raw/${path.split('/')[3]}` } })
  }
  if (path === '/api/videos/v3/follow') {
    return Promise.resolve({ ok: true, status: 200, data: { url: '/media/hls/k3/index.m3u8', key: 'k3' } })
  }
  if (path === '/api/rooms/r1/stream') {
    return Promise.resolve({ ok: true, status: 200, data: { url: 'https://cdn.example/live/r1.flv?sign=abc', protocol: 'flv' } })
  }
  if (path === '/api/rooms/r1/live') {
    return Promise.resolve({ ok: true, status: 200, data: { url: '/media/live/r1.m3u8', key: 'live-r1' } })
  }
  if (method && method !== 'GET') {
    return Promise.resolve({ ok: true, status: 200, data: { ok: true } })
  }
  return Promise.resolve({ ok: true, status: 200, data: {} })
}

const requestRecordingApi = vi.fn(mockApi)

beforeEach(() => {
  requests = []
  requestRecordingApi.mockClear()
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { requestRecordingApi }
  if (!window.matchMedia) {
    window.matchMedia = (() => ({
      matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia
  }
})

afterEach(() => cleanup())

describe('VideosPanel 真实交互', () => {
  it('首次加载请求录像库并渲染主播目录、分组头与卡片', async () => {
    render(<VideosPanel baseUrl="http://127.0.0.1:43123" rooms={[]} ownerPreset={null} />)
    expect(await screen.findByText('场次一')).toBeTruthy()
    expect(screen.getByText('合并成品一')).toBeTruthy()
    expect(screen.getByText('场次二')).toBeTruthy()
    // 左侧主播目录含「全部主播」与两位主播；顶部统计读取后端 totalSize
    expect(screen.getAllByText('主播A').length).toBeGreaterThan(0)
    expect(screen.getAllByText('主播B').length).toBeGreaterThan(0)
    expect(screen.getByText(/共 3 个场次 · 共占用 7\.0 KB/)).toBeTruthy()
    const first = requests.find((r) => r.path.startsWith('/api/videos?'))
    expect(first).toBeTruthy()
    expect(first!.path).toContain('limit=60')
    expect(first!.path).toContain('offset=0')
    expect(first!.method || 'GET').toBe('GET')
  })

  it('点击「已录制」卡片会请求点播接口，并带解析后的媒体地址渲染预览栏', async () => {
    render(<VideosPanel baseUrl="http://127.0.0.1:43123" rooms={[]} ownerPreset={null} />)
    fireEvent.click(await screen.findByText('场次一'))
    const dock = await screen.findByTestId('preview-dock')
    expect(requests.some((r) => r.path === '/api/videos/v1/play')).toBe(true)
    await waitFor(() => expect(dock.getAttribute('data-url')).toBe('http://127.0.0.1:43123/media/raw/v1'))
    expect(dock.textContent).toContain('主播A · 场次一')
  })

  it('点击「录制中」卡片在找不到直播间时自动回退到跟录预览', async () => {
    render(<VideosPanel baseUrl="http://127.0.0.1:43123" rooms={[]} ownerPreset={null} />)
    fireEvent.click(await screen.findByText('场次二'))
    const dock = await screen.findByTestId('preview-dock')
    expect(requests.some((r) => r.path === '/api/videos/v3/follow' && r.method === 'POST')).toBe(true)
    await waitFor(() => expect(dock.getAttribute('data-url')).toBe('http://127.0.0.1:43123/media/hls/k3/index.m3u8'))
  })

  it('点击左侧主播目录后按 owner 重新查询并切到单主播视图', async () => {
    render(<VideosPanel baseUrl="http://127.0.0.1:43123" rooms={[]} ownerPreset={null} />)
    await screen.findByText('场次一')
    const target = Array.from(document.querySelectorAll('.vm-rv-sidebar .vm-rv-dir-item')).find((el) => el.textContent?.includes('主播A'))
    expect(target).toBeTruthy()
    fireEvent.click(target!)
    await waitFor(() => expect(requests.some((r) => r.path.includes('owner=%E4%B8%BB%E6%92%ADA') || decodeURIComponent(r.path).includes('owner=主播A'))).toBe(true))
    expect(await screen.findByText(/当前筛选出 2 场/)).toBeTruthy()
    expect(screen.queryByText('场次二')).toBeNull()
  })

  it('类型筛选与搜索框都会带上查询参数（搜索经防抖后发出）', async () => {
    render(<VideosPanel baseUrl="http://127.0.0.1:43123" rooms={[]} ownerPreset={null} />)
    await screen.findByText('场次一')
    fireEvent.click(screen.getByRole('tab', { name: '正在录制' }))
    await waitFor(() => expect(requests.some((r) => r.path.includes('recording=1'))).toBe(true))
    await waitFor(() => expect(screen.queryByText('场次一')).toBeNull())
    expect(screen.getByText('场次二')).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: '全部' }))
    const input = screen.getByPlaceholderText('搜索标题或主播') as HTMLInputElement
    fireEvent.change(input, { target: { value: '合并' } })
    await waitFor(() => expect(requests.some((r) => decodeURIComponent(r.path).includes('q=合并'))).toBe(true), { timeout: 2000 })
    await waitFor(() => expect(screen.queryByText('场次一')).toBeNull())
    expect(screen.getByText('合并成品一')).toBeTruthy()
  })

  it('ownerPreset 变化时自动清空搜索与类型筛选，切到该主播', async () => {
    const { rerender } = render(<VideosPanel baseUrl="http://127.0.0.1:43123" rooms={[]} ownerPreset={null} />)
    await screen.findByText('场次一')
    rerender(<VideosPanel baseUrl="http://127.0.0.1:43123" rooms={[]} ownerPreset={{ owner: '主播B', nonce: 1 }} />)
    await waitFor(() => expect(requests.some((r) => decodeURIComponent(r.path).includes('owner=主播B'))).toBe(true))
    expect(await screen.findByText(/当前筛选出 1 场/)).toBeTruthy()
    expect(screen.getByText('场次二')).toBeTruthy()
  })
})

describe('RoomsPanel 真实交互', () => {
  const baseProps = {
    baseUrl: 'http://127.0.0.1:43123',
    rooms,
    overview,
    loading: false,
    refreshing: false,
    error: '',
    onRefresh: vi.fn(async () => {}),
    onShowVideos: vi.fn(),
  }

  beforeEach(() => {
    baseProps.onRefresh.mockClear()
    baseProps.onShowVideos.mockClear()
  })

  it('渲染概览统计、卡片与筛选计数，切换筛选后只保留对应直播间', async () => {
    render(<RoomsPanel {...baseProps} />)
    expect(screen.getByText('小明')).toBeTruthy()
    expect(screen.getByText('小红')).toBeTruthy()
    expect(screen.getByText('小刚')).toBeTruthy()
    // 概览磁盘信息来自 overview
    expect(screen.getByText('10.0 GB')).toBeTruthy()
    const chip = (label: RegExp) => screen.getAllByRole('tab').find((el) => label.test(el.textContent || ''))!
    expect(chip(/录制中/).textContent).toContain('1')
    expect(chip(/直播中/).textContent).toContain('1')
    expect(chip(/未监控/).textContent).toContain('1')

    fireEvent.click(chip(/录制中/))
    expect(screen.getByText('小明')).toBeTruthy()
    expect(screen.queryByText('小红')).toBeNull()
    expect(screen.queryByText('小刚')).toBeNull()

    fireEvent.click(chip(/未监控/))
    expect(screen.getByText('小刚')).toBeTruthy()
    expect(screen.queryByText('小明')).toBeNull()

    fireEvent.click(chip(/全部/))
    const input = screen.getByPlaceholderText('搜索主播、直播间标题或备注')
    fireEvent.change(input, { target: { value: '备考' } })
    expect(screen.getByText('小红')).toBeTruthy()
    expect(screen.queryByText('小明')).toBeNull()
  })

  it('点击主操作按钮：录制中的房间直连原始直播链接打开预览，播放失败自动切服务端 HLS 兜底；未监控房间开启监控后触发刷新', async () => {
    render(<RoomsPanel {...baseProps} />)
    // 小明正在录制 → 主按钮为「看直播」，点击后 POST /api/rooms/r1/stream 拿原始直播链接
    fireEvent.click(screen.getByRole('button', { name: /看直播/ }))
    const dock = await screen.findByTestId('preview-dock')
    expect(requests.some((r) => r.path === '/api/rooms/r1/stream' && r.method === 'POST')).toBe(true)
    await waitFor(() => expect(dock.getAttribute('data-url')).toBe('https://cdn.example/live/r1.flv?sign=abc'))
    expect(dock.textContent).toContain('小明 · 直播预览')

    // 直连播放失败一次 → 自动改用服务端 ffmpeg HLS 兜底线路（/api/rooms/r1/live）
    fireEvent.click(screen.getByRole('button', { name: '模拟播放失败' }))
    await waitFor(() => expect(requests.some((r) => r.path === '/api/rooms/r1/live' && r.method === 'POST')).toBe(true))
    await waitFor(() => expect(dock.getAttribute('data-url')).toBe('http://127.0.0.1:43123/media/live/r1.m3u8'))

    // 小刚未监控 → 主按钮为「开启监控」，点击后 PUT 翻转 autoCheck 并刷新
    fireEvent.click(screen.getByRole('button', { name: /开启监控/ }))
    await waitFor(() => expect(requests.some((r) => r.path === '/api/rooms/r3' && r.method === 'PUT' && JSON.stringify(r.body) === JSON.stringify({ autoCheck: true }))).toBe(true))
    expect(baseProps.onRefresh).toHaveBeenCalledWith(true)
  })
})
