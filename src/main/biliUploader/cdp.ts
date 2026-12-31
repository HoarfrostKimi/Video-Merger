// cdp.ts - 极简 CDP（Chrome DevTools Protocol）客户端
// 只依赖 ws，不引入 puppeteer；内置回环 WS URL 白名单与连接/发送生命周期保护。

import WebSocket from 'ws'

export interface CdpTarget {
  id: string
  type: string
  title: string
  url: string
  webSocketDebuggerUrl?: string
}

export class CdpError extends Error {
  constructor(message: string, public readonly data?: unknown) {
    super(message)
    this.name = 'CdpError'
  }
}

type Pending = {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/** CDP 事件监听器：params 由订阅方按事件名声明具体类型（见 on<P>()） */
type CdpListener = (params: unknown, sessionId?: string) => void

/** 仅允许 ws://127.0.0.1:<expectedPort>/devtools/browser/...（防恶意 HTTP 响应把 WS 指到外部主机） */
export function isValidBrowserWsUrl(wsUrl: unknown, expectedPort?: number): boolean {
  if (typeof wsUrl !== 'string' || !wsUrl) return false
  try {
    const u = new URL(wsUrl)
    if (u.protocol !== 'ws:' || u.hostname !== '127.0.0.1') return false
    if (u.username || u.password) return false
    if (!u.pathname.startsWith('/devtools/browser/')) return false
    if (expectedPort !== undefined) {
      if (!Number.isInteger(expectedPort) || expectedPort < 1 || expectedPort > 65535) return false
      const actualPort = u.port ? Number(u.port) : 80
      if (actualPort !== expectedPort) return false
    }
    return true
  } catch {
    return false
  }
}

export class CdpConnection {
  private ws: WebSocket | null = null
  private nextId = 1
  private pending = new Map<number, Pending>()
  private listeners = new Map<string, Set<CdpListener>>()
  private closed = false

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (raw: WebSocket.RawData) => this.onMessage(String(raw)))
    ws.on('close', () => this.onClose(new Error('CDP 连接已关闭')))
    ws.on('error', (err: Error) => this.onClose(new Error(`CDP 连接异常: ${err.message}`)))
  }

  static async connect(wsUrl: string, timeoutMs = 10000): Promise<CdpConnection> {
    if (!isValidBrowserWsUrl(wsUrl)) {
      throw new Error(`拒绝非回环浏览器 WS 地址: ${String(wsUrl)}`)
    }
    return new Promise<CdpConnection>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 })
      let settled = false
      const cleanup = () => { clearTimeout(timer) }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        try { ws.terminate() } catch { /* ignore */ }
        reject(new Error(`连接 CDP 超时（${timeoutMs}ms）: ${wsUrl}`))
      }, timeoutMs)

      ws.once('open', () => {
        // 超时已 reject 后迟到的 open 必须立刻断开，避免留下无主连接
        if (settled) {
          try { ws.terminate() } catch { /* ignore */ }
          return
        }
        settled = true
        cleanup()
        resolve(new CdpConnection(ws))
      })
      ws.once('error', (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(`连接 CDP 失败: ${err.message}`))
      })
    })
  }

  private onMessage(text: string): void {
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { return }
    if (!parsed || typeof parsed !== 'object') return
    const msg = parsed as Record<string, unknown>

    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) {
        const err = msg.error as { message?: unknown; data?: unknown }
        p.reject(new CdpError(`${String(err.message ?? 'CDP 错误')}${err.data ? ' — ' + String(err.data) : ''}`, msg.error))
      } else {
        p.resolve(msg.result)
      }
      return
    }

    if (typeof msg.method === 'string') {
      const set = this.listeners.get(msg.method)
      if (set) {
        const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined
        for (const fn of Array.from(set)) {
          // 单个事件监听器抛错不能影响其他监听器或变成 uncaughtException
          try { fn(msg.params, sessionId) } catch (e) { console.error('[CDP] 事件监听异常:', e) }
        }
      }
    }
  }

  private onClose(err: Error): void {
    if (this.closed) return
    this.closed = true
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  /** 发送命令；检查 WebSocket.OPEN 状态并捕获同步 send 异常 */
  send<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30000): Promise<T> {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP 连接已关闭或未就绪'))
    }
    const ws = this.ws
    const id = this.nextId++
    const payload: Record<string, unknown> = { id, method, params }
    if (sessionId) payload.sessionId = sessionId

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 命令超时（${timeoutMs}ms）: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
      try {
        ws.send(JSON.stringify(payload), (err) => {
          if (err) {
            this.pending.delete(id)
            clearTimeout(timer)
            reject(new Error(`CDP 发送失败 ${method}: ${err.message}`))
          }
        })
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new Error(`CDP 发送异常 ${method}: ${(err as Error)?.message || String(err)}`))
      }
    })
  }

  /** 订阅 CDP 事件；P 为该方法 params 的形状（由调用方按事件名声明） */
  on<P = unknown>(event: string, handler: (params: P, sessionId?: string) => void): () => void {
    let set = this.listeners.get(event)
    if (!set) { set = new Set(); this.listeners.set(event, set) }
    const listener = handler as unknown as CdpListener
    set.add(listener)
    return () => { set!.delete(listener) }
  }

  get isClosed(): boolean { return this.closed }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('CDP 连接已主动关闭')) }
    this.pending.clear()
    try { this.ws?.close() } catch { /* ignore */ }
  }
}

export interface BrowserVersionInfo {
  browser: string
  wsUrl: string
}

/** 读取调试端口 /json/version 并校验 ws 地址回环且端口匹配 */
export async function fetchBrowserVersion(port: number, timeoutMs = 5000): Promise<BrowserVersionInfo> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`非法调试端口: ${port}`)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = (await res.json()) as { webSocketDebuggerUrl?: string; Browser?: string }
    if (!data.webSocketDebuggerUrl || !isValidBrowserWsUrl(data.webSocketDebuggerUrl, port)) {
      throw new Error('响应中的 webSocketDebuggerUrl 不是合法回环调试地址')
    }
    return { browser: data.Browser || '', wsUrl: data.webSocketDebuggerUrl }
  } finally {
    clearTimeout(timer)
  }
}

/** 读取调试端口的 /json/version，返回浏览器 ws 地址 */
export async function fetchBrowserWsUrl(port: number, timeoutMs = 5000): Promise<string> {
  return (await fetchBrowserVersion(port, timeoutMs)).wsUrl
}

/** 列出当前所有 target */
export async function listTargets(port: number, timeoutMs = 5000): Promise<CdpTarget[]> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`非法调试端口: ${port}`)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: ctrl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return (await res.json()) as CdpTarget[]
  } finally {
    clearTimeout(timer)
  }
}
