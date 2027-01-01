// 平台扫码登录纯逻辑：平台归一化、Cookie 域名过滤与 Cookie 头拼接、登录页 URL 白名单
import { describe, it, expect } from 'vitest'
import {
  buildCookieHeader,
  isAllowedLoginUrl,
  matchCookieDomain,
  normalizeLoginPlatform,
  PLATFORM_LOGIN_SPECS,
} from '../src/shared/platformLogin'

describe('平台扫码登录纯逻辑', () => {
  it('normalizeLoginPlatform 只接受受支持的平台键', () => {
    expect(normalizeLoginPlatform('bilibili')).toBe('bilibili')
    expect(normalizeLoginPlatform(' DouYin ')).toBe('douyin')
    expect(normalizeLoginPlatform('xhs')).toBe('xhs')
    expect(normalizeLoginPlatform('unknown')).toBeNull()
    expect(normalizeLoginPlatform(null)).toBeNull()
    expect(normalizeLoginPlatform(123)).toBeNull()
    expect(Object.keys(PLATFORM_LOGIN_SPECS).sort()).toEqual(['bilibili', 'douyin', 'douyu', 'huya', 'tiktok', 'xhs'])
  })

  it('matchCookieDomain 按域名后缀匹配，忽略前导点与大小写', () => {
    expect(matchCookieDomain('.bilibili.com', ['bilibili.com'])).toBe(true)
    expect(matchCookieDomain('passport.bilibili.com', ['bilibili.com'])).toBe(true)
    expect(matchCookieDomain('evilbilibili.com', ['bilibili.com'])).toBe(false)
    expect(matchCookieDomain('bilibili.com.evil.com', ['bilibili.com'])).toBe(false)
    expect(matchCookieDomain('', ['bilibili.com'])).toBe(false)
    expect(matchCookieDomain('.DOUYIN.com', ['douyin.com'])).toBe(true)
  })

  it('buildCookieHeader 只收集目标平台域名的 Cookie，并检测典型登录凭据', () => {
    const cookies = [
      { name: 'SESSDATA', value: 'abc', domain: '.bilibili.com' },
      { name: 'bili_jct', value: 'xyz', domain: '.bilibili.com' },
      { name: 'DedeUserID', value: '42', domain: 'passport.bilibili.com' },
      { name: 'sessionid', value: 'other', domain: '.douyin.com' },
      { name: 'empty', value: '', domain: '.bilibili.com' },
    ]
    const res = buildCookieHeader(cookies, 'bilibili')
    expect(res.cookie).toContain('SESSDATA=abc')
    expect(res.cookie).toContain('bili_jct=xyz')
    expect(res.cookie).toContain('DedeUserID=42')
    expect(res.cookie).not.toContain('sessionid')
    expect(res.cookie).not.toContain('empty')
    expect(res.missing).toEqual([])
  })

  it('缺少典型登录凭据时通过 missing 提示，但仍返回已收集的 Cookie', () => {
    const res = buildCookieHeader([{ name: 'buvid3', value: '1', domain: '.bilibili.com' }], 'bilibili')
    expect(res.cookie).toBe('buvid3=1')
    expect(res.missing).toContain('SESSDATA')

    const empty = buildCookieHeader([], 'douyin')
    expect(empty.cookie).toBe('')
    expect(empty.missing.length).toBeGreaterThan(0)
  })

  it('isAllowedLoginUrl 只允许 http(s) 页面', () => {
    expect(isAllowedLoginUrl('https://passport.bilibili.com/login')).toBe(true)
    expect(isAllowedLoginUrl('http://www.huya.com/')).toBe(true)
    expect(isAllowedLoginUrl('file:///C:/Windows/System32/drivers/etc/hosts')).toBe(false)
    expect(isAllowedLoginUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedLoginUrl('not a url')).toBe(false)
  })
})
