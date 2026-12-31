// @vitest-environment jsdom
// 监控室真实弹幕：协议解包/WBI 签名/订阅筛选纯逻辑 + 页面显示隐藏、无底部进度条
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { deflateSync, brotliCompressSync } from 'zlib'
import {
  DANMAKU_LANE_COUNT,
  DANMAKU_MAX_LENGTH,
  DANMAKU_VISIBLE_KEY,
  collectDanmakuTargets,
  danmakuDurationMs,
  isBilibiliRoom,
  isDanmakuLaneBusy,
  loadDanmakuVisible,
  normalizeDanmakuText,
  pickDanmakuLane,
  saveDanmakuVisible,
  type DanmakuStorageLike,
} from '../src/renderer/src/components/recording/monitorDanmaku'
import {
  LiveDanmakuHub,
  buildWbiMixinKey,
  buildWbiQuery,
  decodeDanmakuPackets,
  encodeDanmakuPacket,
  parseDanmakuBody,
  wbiKeyFromUrl,
} from '../src/main/bilibiliDanmaku'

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

/** 手工拼一帧 B 站弹幕协议包（用于测试解包）。 */
function rawFrame(op: number, ver: number, body: Buffer): Buffer {
  const header = Buffer.alloc(16)
  header.writeInt32BE(16 + body.length, 0)
  header.writeInt16BE(16, 4)
  header.writeInt16BE(ver, 6)
  header.writeInt32BE(op, 8)
  header.writeInt32BE(0, 12)
  return Buffer.concat([header, body])
}

describe('monitorDanmaku 纯逻辑', () => {
  it('规范化弹幕文本：压缩空白、去首尾、截断到最大长度，非字符串返回空', () => {
    expect(normalizeDanmakuText('  你好   世界  ')).toBe('你好 世界')
    expect(normalizeDanmakuText('x'.repeat(100))).toHaveLength(DANMAKU_MAX_LENGTH)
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

  it('识别 B 站房间并只挑出正在直播、房间号合法的目标', () => {
    expect(isBilibiliRoom({ providerId: 'Bilibili' })).toBe(true)
    expect(isBilibiliRoom({ platform: '哔哩哔哩' })).toBe(true)
    expect(isBilibiliRoom({ platform: 'bilibili' })).toBe(true)
    expect(isBilibiliRoom({ providerId: 'DouYin', platform: '抖音' })).toBe(false)

    const targets = collectDanmakuTargets([
      { id: 'a', living: true, providerId: 'Bilibili', platform: '哔哩哔哩', channelId: '1001' },
      { id: 'b', living: false, providerId: 'Bilibili', platform: '哔哩哔哩', channelId: '1002' },
      { id: 'c', living: true, providerId: 'DouYin', platform: '抖音', channelId: '1003' },
      { id: 'd', living: true, providerId: 'Bilibili', platform: '哔哩哔哩', channelId: 'abc' },
      { id: 'a', living: true, providerId: 'Bilibili', platform: '哔哩哔哩', channelId: '1001' },
    ])
    expect(targets).toEqual([{ roomId: 'a', channelId: '1001' }])
  })

  it('滚动时长随文本长度增加且夹在 8s~16s', () => {
    expect(danmakuDurationMs('短')).toBeGreaterThanOrEqual(8000)
    expect(danmakuDurationMs('这是一条比较长的弹幕内容测试文本')).toBeGreaterThan(danmakuDurationMs('短'))
    expect(danmakuDurationMs('长'.repeat(100))).toBe(16000)
  })

  it('轨道占用：同一轨道前 45% 时间内视为忙碌，空闲轨道优先分配', () => {
    const now = 10_000
    const active = [{ lane: 0, startedAt: 9_000, durationMs: 10_000 }]
    expect(isDanmakuLaneBusy(active, 0, now)).toBe(true)
    expect(isDanmakuLaneBusy(active, 1, now)).toBe(false)
    expect(pickDanmakuLane(active, now, DANMAKU_LANE_COUNT)).toBe(1)
    expect(pickDanmakuLane(active, 9_000 + 5_000, DANMAKU_LANE_COUNT)).toBe(0)
    const allBusy = [
      { lane: 0, startedAt: 9_800, durationMs: 10_000 },
      { lane: 1, startedAt: 9_800, durationMs: 10_000 },
    ]
    expect(pickDanmakuLane(allBusy, now, DANMAKU_LANE_COUNT)).toBeNull()
  })
})

describe('bilibiliDanmaku 协议与签名', () => {
  it('编解码普通包与 zlib / brotli 压缩帧并提取 DANMU_MSG 文本', () => {
    const payload = JSON.stringify({
      cmd: 'DANMU_MSG:4:0:2:2:2:2',
      info: [[], '  主播好厉害  ', [1, '观众甲']],
    })
    const inner = encodeDanmakuPacket(5, payload)
    const decodedPlain = decodeDanmakuPackets(inner)
    expect(decodedPlain).toHaveLength(1)
    expect(decodedPlain[0]).toMatchObject({ op: 5, ver: 1 })
    expect(parseDanmakuBody(decodedPlain[0].body)).toEqual({ text: '主播好厉害', user: '观众甲' })

    const zlibFrame = rawFrame(5, 2, deflateSync(inner))
    expect(parseDanmakuBody(decodeDanmakuPackets(zlibFrame)[0].body)?.text).toBe('主播好厉害')
    const brotliFrame = rawFrame(5, 3, brotliCompressSync(inner))
    expect(parseDanmakuBody(decodeDanmakuPackets(brotliFrame)[0].body)?.text).toBe('主播好厉害')
  })

  it('忽略非弹幕命令与损坏数据', () => {
    expect(parseDanmakuBody(Buffer.from('{bad'))).toBeNull()
    expect(parseDanmakuBody(Buffer.from(JSON.stringify({ cmd: 'INTERACT_WORD', info: [] })))).toBeNull()
    expect(parseDanmakuBody(Buffer.from(JSON.stringify({ cmd: 'DANMU_MSG', info: [[], '   '] })))).toBeNull()
    expect(decodeDanmakuPackets(Buffer.from([1, 2, 3]))).toEqual([])
    // 截断帧直接丢弃
    const frame = encodeDanmakuPacket(5, 'x')
    expect(decodeDanmakuPackets(frame.subarray(0, frame.length - 1))).toEqual([])
  })

  it('WBI key 提取、mixinKey 置换与签名查询串符合固定算法', () => {
    const imgKey = wbiKeyFromUrl('https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png')
    const subKey = wbiKeyFromUrl('https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png')
    expect(imgKey).toBe('7cd084941338484aae1ad9425b84077c')
    expect(subKey).toBe('4932caff0ff746eab6f01bf08b70ac45')
    const mixinKey = buildWbiMixinKey(imgKey, subKey)
    expect(mixinKey).toBe('ea1db124af3c7062474693fa704f4ff8')
    expect(buildWbiQuery({ id: '123', type: '0' }, mixinKey, 1700000000)).toMatch(
      /^id=123&type=0&wts=1700000000&w_rid=[0-9a-f]{32}$/,
    )
  })

  it('订阅中心丢弃非法房间号，不建立真实连接', () => {
    const hub = new LiveDanmakuHub(() => undefined)
    hub.sync(1, [{ roomId: 'r1', channelId: 'not-a-number' }])
    expect(hub.activeConnectionCount()).toBe(0)
    hub.clearSubscriber(1)
    hub.disposeAll()
    expect(hub.activeConnectionCount()).toBe(0)
  })
})

const liveRoom: RecordingRoom = {
  id: 'r1',
  name: '测试主播',
  owner: '测试主播',
  providerId: 'Bilibili',
  platform: '哔哩哔哩',
  channelId: '1001',
  living: true,
  autoCheck: true,
}

type LiveHandler = (msg: { roomId: string; text: string; user: string; ts: number }) => void

let liveHandler: LiveHandler | null = null
let syncLiveDanmaku: ReturnType<typeof vi.fn>
let onLiveDanmaku: ReturnType<typeof vi.fn>

beforeEach(() => {
  window.localStorage.clear()
  liveHandler = null
  syncLiveDanmaku = vi.fn(async () => undefined)
  onLiveDanmaku = vi.fn((cb: LiveHandler) => {
    liveHandler = cb
    return () => {
      liveHandler = null
    }
  })
  ;(window as unknown as { api: unknown }).api = { syncLiveDanmaku, onLiveDanmaku }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('MonitorWall 实时弹幕与底部控件', () => {
  it('订阅正在直播的 B 站房间，收到真实弹幕后滚动显示在网格上方独立区域', async () => {
    const { container } = render(<MonitorWall baseUrl="http://127.0.0.1:43123" rooms={[liveRoom]} loading={false} />)

    expect(syncLiveDanmaku).toHaveBeenCalledWith([{ roomId: 'r1', channelId: '1001' }])
    expect(onLiveDanmaku).toHaveBeenCalled()

    const danmaku = screen.getByTestId('monitor-danmaku')
    const topbar = container.querySelector('.vm-mw-topbar')
    const grid = container.querySelector('.vm-mw-grid')
    expect(topbar?.contains(danmaku)).toBe(true)
    // 弹幕槽位于网格之外，不会覆盖监控画面
    expect(grid?.contains(danmaku)).toBe(false)

    act(() => {
      liveHandler?.({ roomId: 'r1', text: '主播好厉害', user: '观众甲', ts: Date.now() })
    })
    const flying = await screen.findByText('主播好厉害', {}, { timeout: 1500 })
    expect(flying.className).toContain('vm-mw-danmaku-item')
    expect(flying.getAttribute('data-room-id')).toBe('r1')

    // 非订阅房间的弹幕不显示
    act(() => {
      liveHandler?.({ roomId: 'other-room', text: '不该出现的弹幕', user: '路人', ts: Date.now() })
    })
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(screen.queryByText('不该出现的弹幕')).toBeNull()
  })

  it('支持隐藏 / 显示实时弹幕：隐藏时整体移除不占位并退订，重新显示后恢复订阅', () => {
    render(<MonitorWall baseUrl="http://127.0.0.1:43123" rooms={[liveRoom]} loading={false} />)
    expect(screen.getByTestId('monitor-danmaku')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /隐藏弹幕/ }))
    expect(screen.queryByTestId('monitor-danmaku')).toBeNull()
    expect(window.localStorage.getItem(DANMAKU_VISIBLE_KEY)).toBe('0')
    expect(syncLiveDanmaku).toHaveBeenLastCalledWith([])

    fireEvent.click(screen.getByRole('button', { name: /显示弹幕/ }))
    expect(screen.getByTestId('monitor-danmaku')).toBeTruthy()
    expect(window.localStorage.getItem(DANMAKU_VISIBLE_KEY)).toBe('1')
    expect(syncLiveDanmaku).toHaveBeenLastCalledWith([{ roomId: 'r1', channelId: '1001' }])
  })

  it('无正在直播的 B 站房间时提示等待，不渲染任何假弹幕或发送框', () => {
    render(<MonitorWall baseUrl="http://127.0.0.1:43123" rooms={[]} loading={false} />)
    expect(screen.getByText('暂无正在直播的 B 站直播间弹幕')).toBeTruthy()
    expect(document.querySelector('.vm-mw-danmaku-form')).toBeNull()
    expect(document.querySelector('.vm-mw-danmaku-input')).toBeNull()
    expect(document.querySelector('.vm-mw-danmaku-item')).toBeNull()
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
