// @vitest-environment jsdom
// 监控室抖音实时弹幕：biliLive-tools 同款协议解包/签名/订阅筛选纯逻辑 + 页面显示隐藏、无底部进度条
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { gzipSync } from 'zlib'
import {
  DANMAKU_LANE_COUNT,
  DANMAKU_MAX_LENGTH,
  DANMAKU_VISIBLE_KEY,
  collectDanmakuTargets,
  danmakuDurationMs,
  isDanmakuLaneBusy,
  isDouyinRoom,
  loadDanmakuVisible,
  normalizeDanmakuText,
  pickDanmakuLane,
  saveDanmakuVisible,
  type DanmakuStorageLike,
} from '../src/renderer/src/components/recording/monitorDanmaku'
import {
  LiveDanmakuHub,
  buildDouyinWsUrl,
  decodeDouyinChatMessage,
  decodeDouyinPushFrame,
} from '../src/main/douyinDanmaku'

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

// ---- 测试用最小 protobuf 编码器（仅用于拼出抖音服务端同构帧） ----
function varint(value: bigint | number): Buffer {
  let n = typeof value === 'bigint' ? value : BigInt(value)
  const out: number[] = []
  do {
    let byte = Number(n & 0x7fn)
    n >>= 7n
    if (n > 0n) byte |= 0x80
    out.push(byte)
  } while (n > 0n)
  return Buffer.from(out)
}

function bytesField(fieldNo: number, body: Buffer): Buffer {
  return Buffer.concat([varint((fieldNo << 3) | 2), varint(body.length), body])
}

function stringField(fieldNo: number, value: string): Buffer {
  return bytesField(fieldNo, Buffer.from(value, 'utf8'))
}

function varintField(fieldNo: number, value: bigint | number): Buffer {
  return Buffer.concat([varint((fieldNo << 3) | 0), varint(value)])
}

function makeChatPayload(text: string, nickName: string): Buffer {
  const user = stringField(3, nickName)
  return Buffer.concat([bytesField(2, user), stringField(3, text)])
}

function makePushFrame(payload: Buffer, opts: { logId?: bigint; needAck?: boolean; internalExt?: string } = {}): Buffer {
  return Buffer.concat([
    varintField(2, opts.logId ?? 123456n),
    bytesField(8, payload),
  ])
}

function makeResponse(messages: Array<{ method: string; payload: Buffer }>, opts: { needAck?: boolean; internalExt?: string } = {}): Buffer {
  const parts: Buffer[] = []
  for (const msg of messages) {
    const message = Buffer.concat([stringField(1, msg.method), bytesField(2, msg.payload)])
    parts.push(bytesField(1, message))
  }
  if (opts.internalExt) parts.push(stringField(5, opts.internalExt))
  if (opts.needAck) parts.push(varintField(9, 1))
  return Buffer.concat(parts)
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

  it('识别抖音房间并只挑出正在直播、频道标识合法的目标（含自定义频道号与 liveId）', () => {
    expect(isDouyinRoom({ providerId: 'DouYin' })).toBe(true)
    expect(isDouyinRoom({ platform: '抖音' })).toBe(true)
    expect(isDouyinRoom({ platform: 'douyin' })).toBe(true)
    expect(isDouyinRoom({ providerId: 'HuYa', platform: '虎牙' })).toBe(false)

    const targets = collectDanmakuTargets([
      { id: 'a', living: true, providerId: 'DouYin', platform: '抖音', channelId: '55434064794', liveId: '7718719711470816026' },
      { id: 'b', living: true, providerId: 'DouYin', platform: '抖音', channelId: 'Seemytry' },
      { id: 'c', living: false, providerId: 'DouYin', platform: '抖音', channelId: '1002', liveId: '7718719711470816027' },
      { id: 'd', living: true, providerId: 'HuYa', platform: '虎牙', channelId: '1003' },
      { id: 'e', living: true, providerId: 'DouYin', platform: '抖音', channelId: '   ' },
      { id: 'a', living: true, providerId: 'DouYin', platform: '抖音', channelId: '55434064794', liveId: '7718719711470816026' },
    ])
    expect(targets).toEqual([
      { roomId: 'a', channelId: '55434064794', liveId: '7718719711470816026' },
      { roomId: 'b', channelId: 'Seemytry' },
    ])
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

describe('douyinDanmaku 协议与签名（biliLive-tools 同款）', () => {
  it('解包 gzip PushFrame → Response → WebcastChatMessage 并生成 ACK', () => {
    const chat = makeChatPayload('  主播好厉害  ', '观众甲')
    const response = makeResponse(
      [
        { method: 'WebcastChatMessage', payload: chat },
        { method: 'WebcastLikeMessage', payload: Buffer.from([0x08, 0x01]) },
        { method: 'WebcastChatMessage', payload: makeChatPayload('第二条弹幕', '观众乙') },
      ],
      { needAck: true, internalExt: 'ext-cursor-1' },
    )
    const frame = makePushFrame(gzipSync(response), { logId: 998877n })
    const decoded = decodeDouyinPushFrame(frame)
    expect(decoded.messages).toEqual([
      { text: '主播好厉害', user: '观众甲' },
      { text: '第二条弹幕', user: '观众乙' },
    ])
    expect(decoded.ack).toBeTruthy()
    // ACK 帧携带 logId(字段2) 与 payloadType=internalExt(字段7)
    expect(decoded.ack!.includes(Buffer.from('ext-cursor-1', 'utf8'))).toBe(true)
    expect(decoded.ack!.includes(Buffer.from('998877'))).toBe(false)
  })

  it('忽略损坏帧、空内容与非弹幕消息', () => {
    expect(decodeDouyinPushFrame(Buffer.from([1, 2, 3]))).toEqual({ messages: [], ack: null })
    const badGzip = makePushFrame(Buffer.from([0x1f, 0x8b, 0x00, 0x01]))
    expect(decodeDouyinPushFrame(badGzip)).toEqual({ messages: [], ack: null })
    const emptyText = makePushFrame(gzipSync(makeResponse([{ method: 'WebcastChatMessage', payload: makeChatPayload('   ', '观众') }])))
    expect(decodeDouyinPushFrame(emptyText).messages).toEqual([])
    expect(decodeDouyinChatMessage(Buffer.from([0xff, 0xff]))).toBeNull()
  })

  it('按 biliLive-tools 参数生成抖音 WSS 地址（含 room_id、signature 与 webmssdk 签名）', () => {
    const url = buildDouyinWsUrl('7725405736699743010')
    const parsed = new URL(url)
    expect(parsed.protocol).toBe('wss:')
    expect(parsed.pathname).toBe('/webcast/im/push/v2/')
    expect(parsed.searchParams.get('room_id')).toBe('7725405736699743010')
    expect(parsed.searchParams.get('app_name')).toBe('douyin_web')
    expect(parsed.searchParams.get('compress')).toBe('gzip')
    expect(parsed.searchParams.get('signature')).toBeTruthy()
    expect(parsed.searchParams.get('signature')).not.toBe('00000000')
    expect(parsed.searchParams.get('user_unique_id')).toMatch(/^\d+$/)
  })

  it('订阅中心丢弃非法目标，不建立真实连接', () => {
    const hub = new LiveDanmakuHub(() => undefined)
    hub.sync(1, [{ roomId: 'r1', channelId: '' }])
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
  providerId: 'DouYin',
  platform: '抖音',
  channelId: 'Seemytry',
  liveId: '7725405736699743010',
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

describe('MonitorWall 抖音实时弹幕与底部控件', () => {
  it('订阅正在直播的抖音房间，收到真实弹幕后滚动显示在网格上方独立区域', async () => {
    const { container } = render(<MonitorWall baseUrl="http://127.0.0.1:43123" rooms={[liveRoom]} loading={false} />)

    expect(syncLiveDanmaku).toHaveBeenCalledWith([
      { roomId: 'r1', channelId: 'Seemytry', liveId: '7725405736699743010' },
    ])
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
    expect(syncLiveDanmaku).toHaveBeenLastCalledWith([
      { roomId: 'r1', channelId: 'Seemytry', liveId: '7725405736699743010' },
    ])
  })

  it('无正在直播的抖音房间时提示等待，不渲染任何假弹幕或发送框', () => {
    render(<MonitorWall baseUrl="http://127.0.0.1:43123" rooms={[]} loading={false} />)
    expect(screen.getByText('暂无正在直播的抖音直播间弹幕')).toBeTruthy()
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
