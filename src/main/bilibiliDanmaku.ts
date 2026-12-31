// bilibiliDanmaku.ts - B 站直播弹幕：WBI 签名取弹幕服务器、匿名 WebSocket 连接、协议编解码与多窗口订阅管理
// 纯函数（包编解码 / WBI / 弹幕解析）与连接管理器分开导出，便于单测；仅主进程使用（ws + Node 内置模块）。
import { createHash } from 'crypto'
import { brotliDecompressSync, inflateSync } from 'zlib'
import WebSocket from 'ws'

export const BILIBILI_DANMAKU_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const WBI_MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
]

const WBI_TTL_MS = 6 * 60 * 60 * 1000
const ROOM_ID_TTL_MS = 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 10000
const HEARTBEAT_INTERVAL_MS = 25000
const RECONNECT_DELAYS_MS = [3000, 5000, 10000, 30000]
const MAX_SUBSCRIBED_ROOMS = 64
const DANMAKU_TEXT_MAX = 80
const DANMAKU_USER_MAX = 40

const CHANNEL_ID_RE = /^\d{1,15}$/

export interface DanmakuPacket {
  op: number
  ver: number
  body: Buffer
}

export interface ParsedDanmaku {
  text: string
  user: string
}

export interface LiveDanmakuMessage {
  roomId: string
  text: string
  user: string
  ts: number
}

export interface DanmakuTarget {
  roomId: string
  channelId: string
}

/** 构造 B 站直播弹幕协议包头 + 包体。 */
export function encodeDanmakuPacket(op: number, body: string | Buffer = ''): Buffer {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
  const header = Buffer.alloc(16)
  header.writeInt32BE(16 + payload.length, 0)
  header.writeInt16BE(16, 4)
  header.writeInt16BE(1, 6)
  header.writeInt32BE(op, 8)
  header.writeInt32BE(1, 12)
  return Buffer.concat([header, payload])
}

/**
 * 解包服务端下发的一帧数据：op=5 且 protoVer=2(zlib)/3(brotli) 时解压并递归拆出内部消息包；
 * 损坏/截断的数据尽量跳过，不抛异常。
 */
export function decodeDanmakuPackets(buffer: Buffer, depth = 0): DanmakuPacket[] {
  const out: DanmakuPacket[] = []
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return out
  let offset = 0
  while (offset + 16 <= buffer.length) {
    const packetLen = buffer.readInt32BE(offset)
    if (packetLen < 16 || offset + packetLen > buffer.length) break
    const headerLen = buffer.readInt16BE(offset + 4)
    const ver = buffer.readInt16BE(offset + 6)
    const op = buffer.readInt32BE(offset + 8)
    const bodyStart = Math.min(offset + Math.max(16, headerLen), offset + packetLen)
    const body = buffer.subarray(bodyStart, offset + packetLen)
    if (op === 5 && (ver === 2 || ver === 3) && depth < 3) {
      try {
        const inflated = ver === 2 ? inflateSync(body) : brotliDecompressSync(body)
        out.push(...decodeDanmakuPackets(inflated, depth + 1))
      } catch {
        /* 解压失败跳过该帧 */
      }
    } else {
      out.push({ op, ver, body })
    }
    offset += packetLen
  }
  return out
}

/** 从 op=5 的 JSON 包体提取普通弹幕（DANMU_MSG*）；非弹幕或格式异常返回 null。 */
export function parseDanmakuBody(body: Buffer): ParsedDanmaku | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const record = parsed as { cmd?: unknown; info?: unknown }
  if (typeof record.cmd !== 'string' || !record.cmd.startsWith('DANMU_MSG')) return null
  if (!Array.isArray(record.info)) return null
  const rawText = record.info[1]
  if (typeof rawText !== 'string') return null
  const text = rawText.replace(/\s+/g, ' ').trim().slice(0, DANMAKU_TEXT_MAX)
  if (!text) return null
  const userSlot = record.info[2]
  const rawUser = Array.isArray(userSlot) ? userSlot[1] : ''
  const user = typeof rawUser === 'string' ? rawUser.trim().slice(0, DANMAKU_USER_MAX) : ''
  return { text, user }
}

/** 从 WBI 图片地址取 key（文件名去扩展名）。 */
export function wbiKeyFromUrl(url: string): string {
  if (typeof url !== 'string' || !url) return ''
  const file = url.split('/').pop() || ''
  const dot = file.indexOf('.')
  return dot >= 0 ? file.slice(0, dot) : file
}

/** 用 imgKey + subKey 按 B 站固定置换表生成 mixinKey（取前 32 位）。 */
export function buildWbiMixinKey(imgKey: string, subKey: string): string {
  const raw = `${imgKey}${subKey}`
  let out = ''
  for (const index of WBI_MIXIN_KEY_ENC_TAB) {
    if (index < raw.length) out += raw[index]
  }
  return out.slice(0, 32)
}

/** 生成带 wts 与 w_rid 的 WBI 签名查询串（按 key 排序、过滤 !'()*）。 */
export function buildWbiQuery(params: Record<string, string>, mixinKey: string, wts: number): string {
  const withWts: Record<string, string> = { ...params, wts: String(wts) }
  const query = Object.keys(withWts)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(withWts[key].replace(/[!'()*]/g, ''))}`)
    .join('&')
  const rid = createHash('md5').update(query + mixinKey).digest('hex')
  return `${query}&w_rid=${rid}`
}

interface FetchJsonOptions {
  referer?: string
  timeoutMs?: number
  headers?: Record<string, string>
}

async function fetchJson<T>(url: string, options: FetchJsonOptions = {}): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': BILIBILI_DANMAKU_UA,
        Referer: options.referer || 'https://live.bilibili.com/',
        Accept: 'application/json, text/plain, */*',
        ...(options.headers || {}),
      },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return (await res.json()) as T
  } finally {
    clearTimeout(timer)
  }
}

let wbiCache: { mixinKey: string; at: number } | null = null
const realRoomCache = new Map<string, { roomId: number; at: number }>()

async function getWbiMixinKey(): Promise<string> {
  if (wbiCache && Date.now() - wbiCache.at < WBI_TTL_MS) return wbiCache.mixinKey
  const nav = await fetchJson<{ data?: { wbi_img?: { img_url?: string; sub_url?: string } } }>(
    'https://api.bilibili.com/x/web-interface/nav',
    { referer: 'https://www.bilibili.com/' },
  )
  const imgKey = wbiKeyFromUrl(nav.data?.wbi_img?.img_url || '')
  const subKey = wbiKeyFromUrl(nav.data?.wbi_img?.sub_url || '')
  if (!imgKey || !subKey) throw new Error('获取 WBI 签名密钥失败')
  const mixinKey = buildWbiMixinKey(imgKey, subKey)
  wbiCache = { mixinKey, at: Date.now() }
  return mixinKey
}

async function resolveRealRoomId(channelId: string): Promise<number> {
  const cached = realRoomCache.get(channelId)
  if (cached && Date.now() - cached.at < ROOM_ID_TTL_MS) return cached.roomId
  const res = await fetchJson<{ code?: number; data?: { room_id?: number; live_status?: number } }>(
    `https://api.live.bilibili.com/room/v1/Room/room_init?id=${encodeURIComponent(channelId)}`,
    { referer: `https://live.bilibili.com/${channelId}` },
  )
  const roomId = res.data?.room_id
  if (res.code !== 0 || typeof roomId !== 'number' || !Number.isFinite(roomId)) {
    throw new Error(`直播间 ${channelId} 不存在或暂时不可用`)
  }
  realRoomCache.set(channelId, { roomId, at: Date.now() })
  return roomId
}

interface DanmuHost {
  host: string
  wss_port: number
}

interface DanmuRoomInfo {
  realRoomId: number
  token: string
  hosts: DanmuHost[]
}

/** 找真实房间号并用 WBI 签名调 getDanmuInfo 拿弹幕 token 与服务器列表。 */
export async function fetchDanmuRoomInfo(channelId: string): Promise<DanmuRoomInfo> {
  if (!CHANNEL_ID_RE.test(channelId)) throw new Error('直播间房间号不合法')
  const realRoomId = await resolveRealRoomId(channelId)
  const mixinKey = await getWbiMixinKey()
  const query = buildWbiQuery({ id: String(realRoomId), type: '0' }, mixinKey, Math.round(Date.now() / 1000))
  const res = await fetchJson<{
    code?: number
    message?: string
    data?: { token?: string; host_list?: Array<{ host?: string; wss_port?: number }> }
  }>(`https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${query}`, {
    referer: `https://live.bilibili.com/${realRoomId}`,
  })
  const token = res.data?.token
  const hosts = (res.data?.host_list || [])
    .filter((h): h is { host: string; wss_port: number } => typeof h.host === 'string' && !!h.host && typeof h.wss_port === 'number')
    .map((h) => ({ host: h.host, wss_port: h.wss_port }))
  if (res.code !== 0 || !token || hosts.length === 0) {
    throw new Error(res.message || `获取直播间 ${channelId} 弹幕服务器失败`)
  }
  return { realRoomId, token, hosts }
}

/** 单个直播间的弹幕长连接：连上后认证 → 心跳，断开自动退避重连。 */
class BilibiliDanmakuConnection {
  private readonly channelId: string
  private readonly onMessage: (msg: ParsedDanmaku & { channelId: string }) => void
  private ws: WebSocket | null = null
  private heartbeat: NodeJS.Timeout | null = null
  private retryTimer: NodeJS.Timeout | null = null
  private disposed = false
  private attempts = 0
  private generation = 0

  constructor(channelId: string, onMessage: (msg: ParsedDanmaku & { channelId: string }) => void) {
    this.channelId = channelId
    this.onMessage = onMessage
  }

  start(): void {
    if (this.disposed) return
    void this.connect()
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
    this.stopHeartbeat()
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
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

  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat)
      this.heartbeat = null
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
      const info = await fetchDanmuRoomInfo(this.channelId)
      if (this.disposed || gen !== this.generation) return
      const host = info.hosts[0]
      const ws = new WebSocket(`wss://${host.host}:${host.wss_port}/sub`, {
        headers: {
          'User-Agent': BILIBILI_DANMAKU_UA,
          Origin: 'https://live.bilibili.com',
        },
        handshakeTimeout: FETCH_TIMEOUT_MS,
      })
      this.ws = ws

      ws.on('open', () => {
        if (this.disposed || this.ws !== ws) return
        try {
          ws.send(
            encodeDanmakuPacket(
              7,
              JSON.stringify({
                uid: 0,
                roomid: info.realRoomId,
                protover: 3,
                buvid: '',
                platform: 'web',
                type: 2,
                key: info.token,
              }),
            ),
          )
          this.startHeartbeat(ws)
        } catch {
          this.closeSocket(ws)
        }
      })

      ws.on('message', (raw: WebSocket.RawData) => {
        if (this.disposed || this.ws !== ws) return
        const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer)
        for (const packet of decodeDanmakuPackets(buf)) {
          if (packet.op === 8) {
            const code = this.parseAuthCode(packet.body)
            if (code !== 0) this.closeSocket(ws)
            else this.attempts = 0
          } else if (packet.op === 5) {
            const msg = parseDanmakuBody(packet.body)
            if (msg) this.onMessage({ ...msg, channelId: this.channelId })
          }
        }
      })

      ws.on('close', () => {
        if (this.ws === ws) this.ws = null
        this.stopHeartbeat()
        this.scheduleRetry()
      })

      ws.on('error', () => {
        // 错误后一般紧跟 close；此处兜底避免无 close 时卡死
        if (this.ws === ws) this.closeSocket(ws)
      })
    } catch {
      if (!this.disposed && gen === this.generation) this.scheduleRetry()
    }
  }

  private parseAuthCode(body: Buffer): number {
    try {
      const parsed = JSON.parse(body.toString('utf8')) as { code?: unknown }
      return typeof parsed.code === 'number' ? parsed.code : -1
    } catch {
      return -1
    }
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat()
    const beat = (): void => {
      if (this.disposed || this.ws !== ws) return
      try {
        ws.send(encodeDanmakuPacket(2, '[object Object]'))
      } catch {
        /* 连接已断由 close 处理 */
      }
    }
    beat()
    this.heartbeat = setInterval(beat, HEARTBEAT_INTERVAL_MS)
  }

  private closeSocket(ws: WebSocket): void {
    if (this.ws === ws) this.ws = null
    this.stopHeartbeat()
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
 * 多窗口弹幕订阅中心：按 webContents 记录它想看哪些直播间，按频道号维护唯一连接；
 * 所有窗口都取消后自动断开连接，收到弹幕时转发给订阅了该直播间的窗口。
 */
export class LiveDanmakuHub {
  private readonly send: DanmakuSender
  private readonly subscribers = new Map<number, Map<string, string>>()
  private readonly connections = new Map<string, BilibiliDanmakuConnection>()

  constructor(send: DanmakuSender) {
    this.send = send
  }

  /** 替换某个窗口的订阅集合（只接受 roomId + channelId 列表，自动去重与限量）。 */
  sync(webContentsId: number, targets: DanmakuTarget[]): void {
    const map = new Map<string, string>()
    for (const item of Array.isArray(targets) ? targets : []) {
      if (!item || typeof item.roomId !== 'string' || typeof item.channelId !== 'string') continue
      if (!item.roomId || !CHANNEL_ID_RE.test(item.channelId)) continue
      if (map.size >= MAX_SUBSCRIBED_ROOMS) break
      map.set(item.roomId, item.channelId)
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
    const needed = new Set<string>()
    for (const map of this.subscribers.values()) {
      for (const channelId of map.values()) needed.add(channelId)
    }
    for (const [channelId, conn] of this.connections) {
      if (!needed.has(channelId)) {
        conn.dispose()
        this.connections.delete(channelId)
      }
    }
    for (const channelId of needed) {
      if (this.connections.has(channelId)) continue
      const conn = new BilibiliDanmakuConnection(channelId, (msg) => this.broadcast(msg))
      this.connections.set(channelId, conn)
      conn.start()
    }
  }

  private broadcast(msg: ParsedDanmaku & { channelId: string }): void {
    const ts = Date.now()
    for (const [webContentsId, map] of this.subscribers) {
      let matchedRoomId: string | null = null
      for (const [roomId, channelId] of map) {
        if (channelId === msg.channelId) {
          matchedRoomId = roomId
          break
        }
      }
      if (!matchedRoomId) continue
      this.send(webContentsId, { roomId: matchedRoomId, text: msg.text, user: msg.user, ts })
    }
  }
}
