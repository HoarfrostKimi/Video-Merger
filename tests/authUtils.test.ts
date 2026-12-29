import { describe, it, expect } from 'vitest'
import {
  hashPassword, isPasswordHash, verifyPassword,
  SessionStore, parseCookies, buildSessionCookie, buildClearSessionCookie
} from '../src/main/authUtils'

describe('authUtils 密码哈希', () => {
  it('生成带随机盐的 scrypt 哈希，相同密码两次哈希不同且格式可识别', () => {
    const a = hashPassword('hello123')
    const b = hashPassword('hello123')
    expect(a.startsWith('scrypt$')).toBe(true)
    expect(a).not.toBe(b)
    expect(isPasswordHash(a)).toBe(true)
    expect(a).not.toContain('hello123')
  })

  it('正确密码通过、错误密码/非字符串/空哈希拒绝，不受密码长度差异影响', () => {
    const h = hashPassword('P@ssw0rd!')
    expect(verifyPassword('P@ssw0rd!', h)).toBe(true)
    expect(verifyPassword('wrong', h)).toBe(false)
    expect(verifyPassword('P@ssw0rd!-extra', h)).toBe(false)
    expect(verifyPassword('', h)).toBe(false)
    expect(verifyPassword(123 as any, h)).toBe(false)
    expect(verifyPassword('x', '')).toBe(false)
    expect(verifyPassword('x', 'scrypt$1$bad$short')).toBe(false)
  })

  it('兼容旧版明文配置校验，便于首次登录后迁移', () => {
    expect(isPasswordHash('legacy-pass')).toBe(false)
    expect(verifyPassword('legacy-pass', 'legacy-pass')).toBe(true)
    expect(verifyPassword('legacy-pass2', 'legacy-pass')).toBe(false)
  })

  it('拒绝畸形或异常参数的哈希格式', () => {
    expect(isPasswordHash('scrypt$3$' + 'a'.repeat(32) + '$' + 'b'.repeat(128))).toBe(false)
    expect(isPasswordHash('plain')).toBe(false)
  })
})

describe('authUtils SessionStore', () => {
  it('签发 64 位十六进制随机令牌、不同会话令牌不同、支持单独吊销与清空', () => {
    const store = new SessionStore()
    const t1 = store.create()
    const t2 = store.create()
    expect(t1).toMatch(/^[0-9a-f]{64}$/)
    expect(t1).not.toBe(t2)
    expect(store.validate(t1)).toBe(true)
    expect(store.validate('password-itself')).toBe(false)
    store.delete(t1)
    expect(store.validate(t1)).toBe(false)
    expect(store.validate(t2)).toBe(true)
    store.clear()
    expect(store.validate(t2)).toBe(false)
    expect(store.size).toBe(0)
  })

  it('超过 TTL 自动失效（可控时钟测试，滑动续期）', () => {
    let now = 1000
    const store = new SessionStore({ ttlMs: 10_000, now: () => now })
    const t = store.create()
    now += 8000
    expect(store.validate(t)).toBe(true) // touch 续期到 18000
    now += 9000 // 17000，未超过续期后 TTL
    expect(store.validate(t, false)).toBe(true)
    now += 2000 // 19000 > 18000，过期
    expect(store.validate(t)).toBe(false)
  })
})

describe('authUtils Cookie 工具', () => {
  it('Session Cookie 带 HttpOnly 与 SameSite=Strict，清除 Cookie Max-Age=0', () => {
    const c = buildSessionCookie('abc123', 3600)
    expect(c).toContain('vmSession=abc123')
    expect(c).toContain('HttpOnly')
    expect(c).toContain('SameSite=Strict')
    expect(c).toContain('Max-Age=3600')
    expect(buildClearSessionCookie()).toContain('Max-Age=0')
  })

  it('parseCookies 处理多 Cookie 与 URL 编码', () => {
    const c = parseCookies('a=1; vmSession=' + encodeURIComponent('t ok') + '; b=2')
    expect(c.vmSession).toBe('t ok')
    expect(c.a).toBe('1')
    expect(parseCookies(undefined)).toEqual({})
  })
})
