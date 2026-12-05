// cdp.ts - 极简 CDP（Chrome DevTools Protocol）客户端
// 只依赖 ws，不引入 puppeteer，避免几十 MB 依赖与自动化指纹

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
  resolve: (value: any) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/**
 * 浏览器级 CDP 连接。
 * 一个连接可管理多个 target（tab），通过 sessionId 区分。
 */
export class CdpConnection {
  private ws: WebSocket | null = null
  private nextId = 1
  private pending = new Map<number, Pending>()
  private listeners = new Map<string, Set<(params: any, sessionId?: string) => void>>()
  private closed = false

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (raw: WebSocket.RawData) => this.onMessage(String(raw)))
    ws.on('close', () => this.onClose(new Error('CDP 连接已关闭')))
    ws.on('error', (err: Error) => this.onClose(new Error(`CDP 连接异常: ${err.message}`)))
  }

  /** 连接浏览器调试端口（ws://127.0.0.1:port/devtools/browser/<id>） */
  static async connect(wsUrl: string, timeoutMs = 10000): Promise<CdpConnection> {
    return new Promise<CdpConnection>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 })
      const timer = setTimeout(() => {
        try { ws.close() } catch { /* ignore */ }
        reject(new Error(`连接 CDP 超时（${timeoutMs}ms）: ${wsUrl}`))
      }, timeoutMs)

      ws.once('open', () => {
        clearTimeout(timer)
        resolve(new CdpConnection(ws))
      })
      ws.once('error', (err: Error) => {
        clearTimeout(timer)
        reject(new Error(`连接 CDP 失败: ${err.message}`))
      })
    })
  }

  private onMessage(text: string): void {
    let msg: any
    try { msg = JSON.parse(text) } catch { return }

    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) {
        p.reject(new CdpError(`${msg.error.message}${msg.error.data ? ' — ' + msg.error.data : ''}`, msg.error))
      } else {
        p.resolve(msg.result)
      }
      return
    }

    if (msg.method) {
      const set = this.listeners.get(msg.method)
      if (set) for (const fn of set) fn(msg.params, msg.sessionId)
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

  /** 发送命令；sessionId 为空表示浏览器级命令 */
  send<T = any>(method: string, params: Record<string, any> = {}, sessionId?: string, timeoutMs = 30000): Promise<T> {
    if (this.closed || !this.ws) return Promise.reject(new Error('CDP 连接已关闭'))
    const id = this.nextId++
    const payload: Record<string, any> = { id, method, params }
    if (sessionId) payload.sessionId = sessionId

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 命令超时（${timeoutMs}ms）: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.ws!.send(JSON.stringify(payload), (err) => {
        if (err) {
          this.pending.delete(id)
          clearTimeout(timer)
          reject(new Error(`CDP 发送失败 ${method}: ${err.message}`))
        }
      })
    })
  }

  /** 监听事件；返回取消函数 */
  on(event: string, handler: (params: any, sessionId?: string) => void): () => void {
    let set = this.listeners.get(event)
    if (!set) { set = new Set(); this.listeners.set(event, set) }
    set.add(handler)
    return () => set!.delete(handler)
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

/** 读取调试端口的 /json/version，返回浏览器 ws 地址 */
export async function fetchBrowserWsUrl(port: number, timeoutMs = 5000): Promise<string> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = (await res.json()) as { webSocketDebuggerUrl?: string }
    if (!data.webSocketDebuggerUrl) throw new Error('响应中没有 webSocketDebuggerUrl')
    return data.webSocketDebuggerUrl
  } finally {
    clearTimeout(timer)
  }
}

/** 列出当前所有 target */
export async function listTargets(port: number, timeoutMs = 5000): Promise<CdpTarget[]> {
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
