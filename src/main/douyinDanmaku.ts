// douyinDanmaku.ts - 抖音直播弹幕：沿用 biliLive-tools 的 DouYinDanma 方式（网页 Cookie + webmssdk 签名 + webcast/im/push/v2）
// 主进程维护长连接并按窗口订阅转发，仅做弹幕文本解析；不包含任何其它平台逻辑。
import { createHash } from 'crypto'
import { gunzipSync } from 'zlib'
import WebSocket from 'ws'
import webmssdkSource from './douyinWebmssdk.txt?raw'

export const DOUYIN_DANMAKU_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'

const DOUYIN_WS_HOST = 'webcast100-ws-web-hl.douyin.com'
const DOUYIN_HOME_URL = 'https://live.douyin.com/'
const COOKIE_TTL_MS = 60 * 60 * 1000
const LIVE_ID_TTL_MS = 10 * 60 * 1000
const FETCH_TIMEOUT_MS = 10000
const HEARTBEAT_INTERVAL_MS = 10000
const WATCHDOG_INTERVAL_MS = 5000
const NO_MESSAGE_TIMEOUT_MS = 100000
const RECONNECT_DELAYS_MS = [3000, 5000, 10000, 30000]
const MAX_SUBSCRIBED_ROOMS = 64
const DANMAKU_TEXT_MAX = 80
const DANMAKU_USER_MAX = 40
const MAX_CHANNEL_ID_LEN = 100

const LIVE_ID_RE = /^\d{6,25}$/

export interface DouyinDanmakuTarget {
  roomId: string
  channelId: string
  /** 直播间内部 id（对应 biliLive-tools liveInfo.liveId）；缺省时由主进程从直播间页面解析 */
  liveId?: string
}

export interface ParsedDouyinDanmaku {
  text: string
  user: string
}

export interface LiveDanmakuMessage {
  roomId: string
  text: string
  user: string
  ts: number
}

export interface DecodedDouyinFrame {
  messages: ParsedDouyinDanmaku[]
  ack: Buffer | null
}

interface ProtoField {
  field: number
  wire: number
  varint?: bigint
  bytes?: Buffer
}

function readVarint(buf: Buffer, offset: number): { value: bigint; offset: number } {
  let result = 0n
  let shift = 0n
  let cursor = offset
  while (cursor < buf.length) {
    const byte = buf[cursor]
    cursor += 1
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value: result, offset: cursor }
    shift += 7n
    if (shift > 70n) throw new Error('varint 过长')
  }
  throw new Error('varint 截断')
}

function encodeVarint(value: bigint | number): Buffer {
  let n = typeof value === 'bigint' ? value : BigInt(value)
  if (n < 0n) n = 0n
  const out: number[] = []
  do {
    let byte = Number(n & 0x7fn)
    n >>= 7n
    if (n > 0n) byte |= 0x80
    out.push(byte)
  } while (n > 0n)
  return Buffer.from(out)
}

function encodeBytesField(fieldNo: number, body: Buffer): Buffer {
  return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(body.length), body])
}

function encodeVarintField(fieldNo: number, value: bigint | number): Buffer {
  return Buffer.concat([encodeVarint((fieldNo << 3) | 0), encodeVarint(value)])
}

/** 最小 protobuf 字段解码器：只支持 wire type 0/1/2/5，遇到损坏数据直接停止。 */
function decodeProtoFields(buf: Buffer): ProtoField[] {
  const fields: ProtoField[] = []
  let offset = 0
  while (offset < buf.length) {
    let key: { value: bigint; offset: number }
    try {
      key = readVarint(buf, offset)
    } catch {
      break
    }
    offset = key.offset
    const field = Number(key.value >> 3n)
    const wire = Number(key.value & 7n)
    if (field <= 0) break
    if (wire === 0) {
      try {
        const v = readVarint(buf, offset)
        offset = v.offset
        fields.push({ field, wire, varint: v.value })
      } catch {
        break
      }
    } else if (wire === 2) {
      let len: { value: bigint; offset: number }
      try {
        len = readVarint(buf, offset)
      } catch {
        break
      }
      offset = len.offset
      const size = Number(len.value)
      if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) break
      fields.push({ field, wire, bytes: buf.subarray(offset, offset + size) })
      offset += size
    } else if (wire === 1) {
      if (offset + 8 > buf.length) break
      offset += 8
    } else if (wire === 5) {
      if (offset + 4 > buf.length) break
      offset += 4
    } else {
      break
    }
  }
  return fields
}

function getFields(fields: ProtoField[], fieldNo: number): ProtoField[] {
  return fields.filter((item) => item.field === fieldNo)
}

function getFirstField(fields: ProtoField[], fieldNo: number): ProtoField | undefined {
  return fields.find((item) => item.field === fieldNo)
}

function fieldToString(field: ProtoField | undefined): string {
  return field && field.bytes ? field.bytes.toString('utf8') : ''
}

function sanitizeText(raw: string, maxLen: number): string {
  let clean = ''
  for (const ch of raw) {
    const code = ch.codePointAt(0) || 0
    clean += code < 32 || code === 127 ? ' ' : ch
  }
  return clean.replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

/** 解码 WebcastChatMessage（字段：common=1, user=2, content=3；User.nickName=3）。 */
export function decodeDouyinChatMessage(payload: Buffer): ParsedDouyinDanmaku | null {
  const fields = decodeProtoFields(payload)
  const text = sanitizeText(fieldToString(getFirstField(fields, 3)), DANMAKU_TEXT_MAX)
  if (!text) return null
  const userField = getFirstField(fields, 2)
  let user = ''
  if (userField && userField.bytes) {
    const userFields = decodeProtoFields(userField.bytes)
    user = sanitizeText(fieldToString(getFirstField(userFields, 3)), DANMAKU_USER_MAX)
  }
  return { text, user }
}

/** 构造 ACK 帧：与 biliLive-tools 的 DouYinDanmaClient 一致，PushFrame{logId, payloadType: internalExt}。 */
function buildDouyinAck(logId: bigint, internalExt: string): Buffer {
  const parts: Buffer[] = []
  if (logId !== 0n) parts.push(encodeVarintField(2, logId))
  if (internalExt) parts.push(encodeBytesField(7, Buffer.from(internalExt, 'utf8')))
  return parts.length ? Buffer.concat(parts) : Buffer.alloc(0)
}

/**
 * 解包一帧抖音 WebSocket 数据：
 * PushFrame(payload 字段 8 为 gzip 压缩的 Response) → Response(messagesList / internalExt / needAck) → Message → ChatMessage。
 * 返回本帧弹幕文本列表与需要回发的 ACK 帧；损坏帧返回空结果。
 */
export function decodeDouyinPushFrame(raw: Buffer): DecodedDouyinFrame {
  const empty: DecodedDouyinFrame = { messages: [], ack: null }
  if (!Buffer.isBuffer(raw) || raw.length === 0) return empty
  let frameFields: ProtoField[]
  try {
    frameFields = decodeProtoFields(raw)
  } catch {
    return empty
  }
  const payloadField = getFirstField(frameFields, 8)
  if (!payloadField || !payloadField.bytes || payloadField.bytes.length === 0) return empty
  let body = payloadField.bytes
  // 服务端下发的是 gzip（payloadEncoding 字段不可信，按魔数判断）
  try {
    if (body.length >= 2 && body[0] === 0x1f && body[1] === 0x8b) body = gunzipSync(body)
  } catch {
    return empty
  }
  let responseFields: ProtoField[]
  try {
    responseFields = decodeProtoFields(body)
  } catch {
    return empty
  }
  const needAck = getFirstField(responseFields, 9)
  const internalExt = fieldToString(getFirstField(responseFields, 5))
  const logIdField = getFirstField(frameFields, 2)
  const ack =
    needAck && needAck.varint === 1n
      ? buildDouyinAck(logIdField && logIdField.varint !== undefined ? logIdField.varint : 0n, internalExt)
      : null

  const messages: ParsedDouyinDanmaku[] = []
  for (const messageField of getFields(responseFields, 1)) {
    if (!messageField.bytes) continue
    const messageFields = decodeProtoFields(messageField.bytes)
    const method = fieldToString(getFirstField(messageFields, 1))
    if (method !== 'WebcastChatMessage') continue
    const payload = getFirstField(messageFields, 2)
    if (!payload || !payload.bytes) continue
    const parsed = decodeDouyinChatMessage(payload.bytes)
    if (parsed) messages.push(parsed)
  }
  return { messages, ack: ack && ack.length > 0 ? ack : null }
}

/** 生成随机 user_unique_id（与 biliLive-tools 相同范围）。 */
export function getDouyinUserUniqueId(): string {
  const value = BigInt(Math.floor(Math.random() * 0x9b6e64a8ec60000)) + 0x654ecf52ac5a0000n
  return value.toString()
}

/** 按 biliLive-tools 的 getXMsStub：把签名参数拼成 k=v 用逗号连接后取 md5。 */
export function buildDouyinXMsStub(params: Record<string, string | number>): string {
  const raw = Object.entries(params)
    .map(([key, value]) => `${key}=${value}`)
    .join(',')
  return createHash('md5').update(raw).digest('hex')
}

type GetSignFn = (md5: string) => string

let cachedGetSign: GetSignFn | null = null

function loadDouyinGetSign(): GetSignFn {
  if (cachedGetSign) return cachedGetSign
  const factory = new Function('createHash', 'Buffer$1', `${webmssdkSource}\nreturn get_sign;`) as (
    hash: typeof createHash,
    bufferCtor: typeof Buffer,
  ) => GetSignFn
  cachedGetSign = factory(createHash, Buffer)
  return cachedGetSign
}

/** 用抖音 webmssdk 计算 WebSocket signature（失败时返回全零占位，与 biliLive-tools 一致）。 */
export function createDouyinSignature(xMsStub: string): string {
  try {
    const signature = loadDouyinGetSign()(xMsStub)
    return typeof signature === 'string' && signature ? signature : '00000000'
  } catch {
    return '00000000'
  }
}

/** 构造抖音弹幕 WebSocket 连接地址（沿用 biliLive-tools DouYinDanmaClient.getWsInfo 的参数）。 */
export function buildDouyinWsUrl(liveId: string, host: string = DOUYIN_WS_HOST): string {
  const userUniqueId = getDouyinUserUniqueId()
  const versionCode = 180800
  const webcastSdkVersion = '1.0.15'
  const sigParams: Record<string, string | number> = {
    live_id: '1',
    aid: '6383',
    version_code: versionCode,
    webcast_sdk_version: webcastSdkVersion,
    room_id: liveId,
    sub_room_id: '',
    sub_channel_id: '',
    did_rule: '3',
    user_unique_id: userUniqueId,
    device_platform: 'web',
    device_type: '',
    ac: '',
    identity: 'audience',
  }
  const signature = createDouyinSignature(buildDouyinXMsStub(sigParams))
  const webcastParams: Record<string, string> = {
    app_name: 'douyin_web',
    room_id: liveId,
    compress: 'gzip',
    version_code: String(versionCode),
    webcast_sdk_version: webcastSdkVersion,
    update_version_code: webcastSdkVersion,
    live_id: '1',
    did_rule: '3',
    user_unique_id: userUniqueId,
    identity: 'audience',
    signature,
    device_platform: 'web',
    cookie_enabled: 'true',
    screen_width: '1920',
    screen_height: '1080',
    browser_language: 'zh-CN',
    browser_platform: 'Win32',
    browser_name: 'Mozilla',
    browser_version: DOUYIN_DANMAKU_UA,
    browser_online: 'true',
    tz_name: 'Etc/GMT-8',
    host: 'https://live.douyin.com',
    aid: '6383',
    endpoint: 'live_pc',
    support_wrds: '1',
    im_path: '/webcast/im/fetch/',
    need_persist_msg_count: '15',
    heartbeatDuration: '0',
  }
  return `wss://${host}/webcast/im/push/v2/?${new URLSearchParams(webcastParams).toString()}`
}

let cookieCache: { cookies: string; at: number } | null = null

/** 取抖音游客 Cookie（ttwid 等），沿用 biliLive-tools 的 live.douyin.com 首页 Set-Cookie 方式并缓存 1 小时。 */
export async function getDouyinCookie(): Promise<string> {
  const now = Date.now()
  if (cookieCache && now - cookieCache.at < COOKIE_TTL_MS) return cookieCache.cookies
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(DOUYIN_HOME_URL, {
      method: 'GET',
      headers: { 'User-Agent': DOUYIN_DANMAKU_UA },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const headers = res.headers as Headers & { getSetCookie?: () => string[] }
    const rawList =
      typeof headers.getSetCookie === 'function'
        ? headers.getSetCookie()
        : [headers.get('set-cookie') || ''].filter(Boolean)
    const cookies = rawList
      .flatMap((cookie) => cookie.split(/,(?=\s*[A-Za-z0-9_-]+=)/))
      .map((cookie) => cookie.split(';')[0].trim())
      .filter(Boolean)
      .join('; ')
    if (!cookies || !cookies.includes('ttwid')) {
      if (cookieCache) return cookieCache.cookies
      throw new Error('抖音首页未返回有效 Cookie')
    }
    cookieCache = { cookies, at: now }
    return cookies
  } finally {
    clearTimeout(timer)
  }
}

const liveIdCache = new Map<string, { liveId: string; at: number }>()

/** 从直播间网页 HTML 解析内部 roomId（liveId），供未携带 liveId 时兜底。 */
export async function resolveDouyinLiveId(channelId: string, cookie?: string): Promise<string> {
  const cached = liveIdCache.get(channelId)
  if (cached && Date.now() - cached.at < LIVE_ID_TTL_MS) return cached.liveId
  const cookies = cookie || (await getDouyinCookie())
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(`https://live.douyin.com/${encodeURIComponent(channelId)}`, {
      headers: {
        'User-Agent': DOUYIN_DANMAKU_UA,
        Cookie: cookies,
        Referer: DOUYIN_HOME_URL,
      },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const html = await res.text()
    const matches = html.matchAll(/\\?"roomId\\?"\s*:\s*\\?"(\d{6,25})\\?"/g)
    let fallback = ''
    for (const match of matches) {
      const candidate = match[1]
      if (LIVE_ID_RE.test(candidate)) {
        if (candidate.length >= 15) {
          liveIdCache.set(channelId, { liveId: candidate, at: Date.now() })
          return candidate
        }
        if (!fallback) fallback = candidate
      }
    }
    if (fallback) {
      liveIdCache.set(channelId, { liveId: fallback, at: Date.now() })
      return fallback
    }
    throw new Error(`未在直播间页面解析到 liveId（${channelId}）`)
  } finally {
    clearTimeout(timer)
  }
}

/** 单个抖音直播间的弹幕长连接：沿用 biliLive-tools 的 Cookie + 签名 WSS + 心跳/ACK/重连策略。 */
class DouyinDanmakuConnection {
  private readonly target: DouyinDanmakuTarget
  private readonly onChat: (msg: ParsedDouyinDanmaku & { channelId: string }) => void
  private ws: WebSocket | null = null
  private heartbeat: NodeJS.Timeout | null = null
  private watchdog: NodeJS.Timeout | null = null
  private retryTimer: NodeJS.Timeout | null = null
  private disposed = false
  private attempts = 0
  private generation = 0
  private lastMessageAt = 0

  constructor(target: DouyinDanmakuTarget, onChat: (msg: ParsedDouyinDanmaku & { channelId: string }) => void) {
    this.target = target
    this.onChat = onChat
  }

  start(): void {
    if (this.disposed) return
    void this.connect()
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
    this.clearTimers()
    const ws = this.ws
    this.ws = null
    if (ws) {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }
  }

  private clearTimers(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat)
      this.heartbeat = null
    }
    if (this.watchdog) {
      clearInterval(this.watchdog)
      this.watchdog = null
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private scheduleRetry(): void {
    if (this.disposed || this.retryTimer) return
    const delay = RECONNECT_DELAYS_MS[Math.min(this.attempts, RECONNECT_DELAYS_MS.length - 1)]
    this.attempts += 1
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.connect()
    }, delay)
  }

  private async connect(): Promise<void> {
    if (this.disposed) return
    const gen = ++this.generation
    try {
      const cookie = await getDouyinCookie()
      if (this.disposed || gen !== this.generation) return
      const liveId =
        this.target.liveId && LIVE_ID_RE.test(this.target.liveId)
          ? this.target.liveId
          : await resolveDouyinLiveId(this.target.channelId, cookie)
      if (this.disposed || gen !== this.generation) return
      const url = buildDouyinWsUrl(liveId)
      const ws = new WebSocket(url, {
        headers: {
          Cookie: cookie,
          'User-Agent': DOUYIN_DANMAKU_UA,
          Origin: 'https://live.douyin.com',
          Referer: DOUYIN_HOME_URL,
        },
        handshakeTimeout: FETCH_TIMEOUT_MS,
      })
      this.ws = ws
      this.lastMessageAt = Date.now()

      ws.on('open', () => {
        if (this.disposed || this.ws !== ws) return
        this.startTimers(ws)
      })

      ws.on('message', (raw: WebSocket.RawData) => {
        if (this.disposed || this.ws !== ws) return
        this.lastMessageAt = Date.now()
        const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer)
        const { messages, ack } = decodeDouyinPushFrame(buf)
        if (ack && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(ack)
          } catch {
            /* 连接断开由 close/error 处理 */
          }
        }
        for (const message of messages) {
          this.onChat({ ...message, channelId: this.target.channelId })
        }
      })

      ws.on('close', () => {
        if (this.ws === ws) this.ws = null
        this.stopSessionTimers()
        this.scheduleRetry()
      })

      ws.on('error', () => {
        if (this.ws === ws) this.closeSocket(ws)
      })
    } catch {
      if (!this.disposed && gen === this.generation) this.scheduleRetry()
    }
  }

  private startTimers(ws: WebSocket): void {
    this.stopSessionTimers()
    this.heartbeat = setInterval(() => {
      if (this.disposed || this.ws !== ws) return
      try {
        ws.send(':\x02hb')
      } catch {
        /* 连接断开由 close 处理 */
      }
    }, HEARTBEAT_INTERVAL_MS)
    this.watchdog = setInterval(() => {
      if (this.disposed || this.ws !== ws) return
      if (Date.now() - this.lastMessageAt > NO_MESSAGE_TIMEOUT_MS) this.closeSocket(ws)
    }, WATCHDOG_INTERVAL_MS)
  }

  private stopSessionTimers(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat)
      this.heartbeat = null
    }
    if (this.watchdog) {
      clearInterval(this.watchdog)
      this.watchdog = null
    }
  }

  private closeSocket(ws: WebSocket): void {
    if (this.ws === ws) this.ws = null
    this.stopSessionTimers()
    try {
      ws.close()
    } catch {
      /* ignore */
    }
    this.scheduleRetry()
  }
}

export type DanmakuSender = (webContentsId: number, message: LiveDanmakuMessage) => void

/**
 * 多窗口弹幕订阅中心：按 webContents 记录它想看的直播间，按频道维护唯一连接；
 * 所有窗口都取消后自动断开连接，收到弹幕后转发给订阅了该直播间的窗口。
 */
export class LiveDanmakuHub {
  private readonly send: DanmakuSender
  private readonly subscribers = new Map<number, Map<string, DouyinDanmakuTarget>>()
  private readonly connections = new Map<string, DouyinDanmakuConnection>()

  constructor(send: DanmakuSender) {
    this.send = send
  }

  /** 替换某个窗口的订阅集合（只接受 roomId + channelId [+ liveId] 列表，自动去重与限量）。 */
  sync(webContentsId: number, targets: DouyinDanmakuTarget[]): void {
    const map = new Map<string, DouyinDanmakuTarget>()
    for (const item of Array.isArray(targets) ? targets : []) {
      if (!item || typeof item.roomId !== 'string' || typeof item.channelId !== 'string') continue
      const roomId = item.roomId.trim()
      const channelId = item.channelId.trim()
      if (!roomId || !channelId || channelId.length > MAX_CHANNEL_ID_LEN) continue
      if (map.size >= MAX_SUBSCRIBED_ROOMS) break
      const liveId = typeof item.liveId === 'string' && LIVE_ID_RE.test(item.liveId.trim()) ? item.liveId.trim() : undefined
      map.set(roomId, { roomId, channelId, liveId })
    }
    if (map.size === 0) this.subscribers.delete(webContentsId)
    else this.subscribers.set(webContentsId, map)
    this.reconcile()
  }

  clearSubscriber(webContentsId: number): void {
    if (this.subscribers.delete(webContentsId)) this.reconcile()
  }

  disposeAll(): void {
    this.subscribers.clear()
    for (const conn of this.connections.values()) conn.dispose()
    this.connections.clear()
  }

  /** 当前活跃连接数（测试/诊断用）。 */
  activeConnectionCount(): number {
    return this.connections.size
  }

  private reconcile(): void {
    const needed = new Map<string, DouyinDanmakuTarget>()
    for (const map of this.subscribers.values()) {
      for (const target of map.values()) {
        if (!needed.has(target.channelId)) needed.set(target.channelId, target)
      }
    }
    for (const [channelId, conn] of this.connections) {
      if (!needed.has(channelId)) {
        conn.dispose()
        this.connections.delete(channelId)
      }
    }
    for (const [channelId, target] of needed) {
      if (this.connections.has(channelId)) continue
      const conn = new DouyinDanmakuConnection(target, (msg) => this.broadcast(msg))
      this.connections.set(channelId, conn)
      conn.start()
    }
  }

  private broadcast(msg: ParsedDouyinDanmaku & { channelId: string }): void {
    const ts = Date.now()
    for (const [webContentsId, map] of this.subscribers) {
      let matchedRoomId: string | null = null
      for (const [roomId, target] of map) {
        if (target.channelId === msg.channelId) {
          matchedRoomId = roomId
          break
        }
      }
      if (!matchedRoomId) continue
      this.send(webContentsId, { roomId: matchedRoomId, text: msg.text, user: msg.user, ts })
    }
  }
}
