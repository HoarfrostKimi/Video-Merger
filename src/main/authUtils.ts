// authUtils.ts - 控制面板认证：密码 scrypt 哈希、常量时间比对、随机会话令牌与 Cookie 工具
// 纯 Node crypto 实现，不依赖 electron，便于 vitest 直接单测。

import { randomBytes, scryptSync, timingSafeEqual } from 'crypto'

export const PASSWORD_MASK = '***'
export const SESSION_COOKIE_NAME = 'vmSession'
const SCRYPT_KEYLEN = 64
const SCRYPT_SALT_BYTES = 16
export const SCRYPT_N = 16384

/** 生成 scrypt$N$saltHex$hashHex 格式的密码哈希 */
export function hashPassword(password: string): string {
  const salt = randomBytes(SCRYPT_SALT_BYTES).toString('hex')
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N }).toString('hex')
  return `scrypt$${SCRYPT_N}$${salt}$${hash}`
}

export function isPasswordHash(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const m = value.match(/^scrypt\$(\d+)\$([0-9a-f]{32})\$([0-9a-f]{128})$/)
  if (!m) return false
  const n = Number(m[1])
  return Number.isInteger(n) && n >= 1024 && n <= 1048576 && (n & (n - 1)) === 0
}

/** 等长常量时间比较；长度不同也执行一次 dummy 比较避免早退（长度本身不作保密） */
function safeEqualBuf(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) {
    timingSafeEqual(a, a)
    return false
  }
  return timingSafeEqual(a, b)
}

export function safeEqualString(a: string, b: string): boolean {
  return safeEqualBuf(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

/** 校验明文密码：支持 scrypt 哈希与旧版明文配置（供首次登录后迁移） */
export function verifyPassword(password: unknown, stored: unknown): boolean {
  if (typeof password !== 'string' || typeof stored !== 'string' || !stored) return false
  if (isPasswordHash(stored)) {
    const parts = stored.split('$')
    const n = Number(parts[1])
    const salt = parts[2]
    const expected = Buffer.from(parts[3], 'hex')
    const actual = scryptSync(password, salt, expected.length, { N: n })
    return safeEqualBuf(actual, expected)
  }
  return safeEqualBuf(Buffer.from(password, 'utf8'), Buffer.from(stored, 'utf8'))
}

export interface SessionStoreOptions {
  ttlMs?: number
  now?: () => number
}

/** 内存随机 Session 存储：默认 30 天滑动过期，重启 App 后需重新登录一次 */
export class SessionStore {
  private sessions = new Map<string, { expiresAt: number }>()
  private readonly ttlMs: number
  private readonly nowFn: () => number
  private lastSweep = 0

  constructor(opts: SessionStoreOptions = {}) {
    this.ttlMs = opts.ttlMs && opts.ttlMs > 0 ? opts.ttlMs : 30 * 24 * 60 * 60 * 1000
    this.nowFn = opts.now || (() => Date.now())
  }

  get maxAgeSeconds(): number {
    return Math.floor(this.ttlMs / 1000)
  }

  private sweepExpired(now: number): void {
    // 避免每次请求全表扫描：超过一分钟扫一次即可
    if (now - this.lastSweep < 60000 && this.sessions.size < 1000) return
    this.lastSweep = now
    for (const [token, s] of this.sessions) {
      if (s.expiresAt <= now) this.sessions.delete(token)
    }
  }

  create(): string {
    const now = this.nowFn()
    this.sweepExpired(now)
    const token = randomBytes(32).toString('hex')
    this.sessions.set(token, { expiresAt: now + this.ttlMs })
    return token
  }

  validate(token: string | undefined | null, touch = true): boolean {
    if (!token || typeof token !== 'string') return false
    const now = this.nowFn()
    const entry = this.sessions.get(token)
    if (!entry) return false
    if (entry.expiresAt <= now) {
      this.sessions.delete(token)
      return false
    }
    if (touch) entry.expiresAt = now + this.ttlMs
    return true
  }

  delete(token: string): void {
    this.sessions.delete(token)
  }

  clear(): void {
    this.sessions.clear()
  }

  get size(): number {
    return this.sessions.size
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header || typeof header !== 'string') return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const rawVal = part.slice(idx + 1).trim()
    try {
      out[key] = decodeURIComponent(rawVal)
    } catch {
      out[key] = rawVal
    }
  }
  return out
}

export function buildSessionCookie(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}`
}

export function buildClearSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`
}
