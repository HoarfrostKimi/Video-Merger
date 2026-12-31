// 直播流取址纯逻辑：直连原始直播地址（FLV/HLS）+ 兜底服务端 HLS 地址解析
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  detectLiveProtocol,
  requestLegacyHlsLive,
  requestRoomLiveSource,
} from '../src/renderer/src/components/recording/liveStream'

interface ApiCall {
  method?: string
  path: string
  body?: unknown
}

function stubApi(handler: (req: ApiCall) => { ok: boolean; status: number; data?: unknown; error?: string }) {
  const calls: ApiCall[] = []
  vi.stubGlobal('window', {
    api: {
      requestRecordingApi: async (req: ApiCall) => {
        calls.push(req)
        return handler(req)
      },
    },
  })
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('detectLiveProtocol', () => {
  it('抖音/B站 FLV 原始地址（带签名参数）判为 flv', () => {
    expect(detectLiveProtocol('http://pull-x4-t5.douyincdn.com/stage/stream-1_or4.flv?expire=1&sign=2')).toBe('flv')
    expect(detectLiveProtocol('https://cn-cq-01.bilivideo.com/live-bvc/live_1.flv?qn=10000')).toBe('flv')
  })

  it('.m3u8 地址（带参数/大写）判为 hls', () => {
    expect(detectLiveProtocol('https://cdn.example.com/live/room1.m3u8')).toBe('hls')
    expect(detectLiveProtocol('https://cdn.example.com/live/ROOM1.M3U8?sign=x')).toBe('hls')
  })

  it('没有扩展名的地址按 flv 处理；空地址不抛错', () => {
    expect(detectLiveProtocol('https://cdn.example.com/live/room1')).toBe('flv')
    expect(detectLiveProtocol('')).toBe('flv')
  })
})

describe('requestRoomLiveSource', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it('POST /api/rooms/:id/stream 并返回原始直播地址与协议', async () => {
    const calls = stubApi(() => ({
      ok: true,
      status: 200,
      data: { url: 'http://pull.example.com/stage/abc.flv?sign=1', protocol: 'flv' },
    }))
    const source = await requestRoomLiveSource('room 1/甲')
    expect(calls).toEqual([{ method: 'POST', path: '/api/rooms/room%201%2F%E7%94%B2/stream', body: undefined }])
    expect(source).toEqual({ url: 'http://pull.example.com/stage/abc.flv?sign=1', protocol: 'flv' })
  })

  it('服务端未给 protocol 时按地址后缀推断', async () => {
    stubApi(() => ({ ok: true, status: 200, data: { url: 'https://cdn.example.com/live/room1.m3u8?x=1' } }))
    const source = await requestRoomLiveSource('r1')
    expect(source.protocol).toBe('hls')
  })

  it('返回空地址或服务端报错时抛错（交给上层显示/兜底）', async () => {
    stubApi(() => ({ ok: true, status: 200, data: { url: '' } }))
    await expect(requestRoomLiveSource('r1')).rejects.toThrow('拿不到直播流地址')
    stubApi(() => ({ ok: false, status: 400, error: '拿不到直播流地址（可能没在直播）' }))
    await expect(requestRoomLiveSource('r1')).rejects.toThrow('拿不到直播流地址（可能没在直播）')
  })
})

describe('requestLegacyHlsLive', () => {
  it('解析回环 HLS 地址并带回会话 key', async () => {
    const calls = stubApi(() => ({
      ok: true,
      status: 200,
      data: { url: '/media/hls/live-r1/index.m3u8', key: 'live-r1' },
    }))
    const res = await requestLegacyHlsLive('r1', 'http://127.0.0.1:43123/')
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/rooms/r1/live' })
    expect(res.key).toBe('live-r1')
    expect(res.source).toEqual({
      url: 'http://127.0.0.1:43123/media/hls/live-r1/index.m3u8',
      protocol: 'hls',
    })
  })
})
