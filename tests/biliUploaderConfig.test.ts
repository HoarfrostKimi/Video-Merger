import { describe, it, expect } from 'vitest'
import {
  isCdpEngine,
  resolveCdpOptions,
  DEFAULT_VISIBILITY,
  VISIBILITY_OPTIONS,
  DEFAULT_DEBUG_PORT,
} from '../src/main/biliUploader/config'

const USER_DATA = 'C:\\Users\\test\\AppData\\Roaming\\video-merger'

describe('isCdpEngine —— 只有显式 cdp 才走新方案', () => {
  it('显式 cdp → true', () => {
    expect(isCdpEngine({ uploadEngine: 'cdp' })).toBe(true)
  })

  it('extension → false', () => {
    expect(isCdpEngine({ uploadEngine: 'extension' })).toBe(false)
  })

  it('未配置 → false（默认保留旧扩展流程，不影响现有行为）', () => {
    expect(isCdpEngine({})).toBe(false)
    expect(isCdpEngine(null)).toBe(false)
    expect(isCdpEngine(undefined)).toBe(false)
  })

  it('非法值 → false（不因脏配置误切到新方案）', () => {
    expect(isCdpEngine({ uploadEngine: 'CDP' })).toBe(false)
    expect(isCdpEngine({ uploadEngine: 'puppeteer' })).toBe(false)
    expect(isCdpEngine({ uploadEngine: '' })).toBe(false)
  })
})

describe('resolveCdpOptions', () => {
  it('空配置：隐私优先默认值 + 独立 profile 目录', () => {
    const o = resolveCdpOptions({}, USER_DATA)
    expect(o.visibility).toBe(DEFAULT_VISIBILITY)
    expect(o.visibility).toBe('仅自己可见')
    expect(o.debugPort).toBe(DEFAULT_DEBUG_PORT)
    // 留空必须落在 App 自己的 userData 下，不能碰用户日常浏览器 profile
    expect(o.userDataDir).toBe(`${USER_DATA}\\bili-profile`)
    expect(o.browserPath).toBeUndefined()
    expect(o.profileDirectory).toBe('Default')
  })

  it('null / undefined 配置不抛错', () => {
    expect(() => resolveCdpOptions(null, USER_DATA)).not.toThrow()
    expect(() => resolveCdpOptions(undefined, USER_DATA)).not.toThrow()
    expect(resolveCdpOptions(null, USER_DATA).visibility).toBe(DEFAULT_VISIBILITY)
  })

  it('白名单内的可见范围原样透传', () => {
    for (const v of VISIBILITY_OPTIONS) {
      expect(resolveCdpOptions({ uploadVisibility: v }, USER_DATA).visibility).toBe(v)
    }
  })

  it('非白名单的可见范围回落到默认值（防止 B站不认的文案导致中止投稿）', () => {
    expect(resolveCdpOptions({ uploadVisibility: '所有人可见' }, USER_DATA).visibility).toBe(DEFAULT_VISIBILITY)
    expect(resolveCdpOptions({ uploadVisibility: '' }, USER_DATA).visibility).toBe(DEFAULT_VISIBILITY)
    expect(resolveCdpOptions({ uploadVisibility: '   ' }, USER_DATA).visibility).toBe(DEFAULT_VISIBILITY)
  })

  it('自定义 profile 目录原样透传（复用已登录浏览器）', () => {
    const o = resolveCdpOptions({ biliProfileDir: 'D:\\my-profile' }, USER_DATA)
    expect(o.userDataDir).toBe('D:\\my-profile')
  })

  it('纯空白的 profile 目录视为未配置', () => {
    expect(resolveCdpOptions({ biliProfileDir: '   ' }, USER_DATA).userDataDir)
      .toBe(`${USER_DATA}\\bili-profile`)
  })

  it('浏览器路径去空白后透传', () => {
    expect(resolveCdpOptions({ biliBrowserPath: '  D:\\chrome.exe  ' }, USER_DATA).browserPath)
      .toBe('D:\\chrome.exe')
    expect(resolveCdpOptions({ biliBrowserPath: '   ' }, USER_DATA).browserPath).toBeUndefined()
  })

  it('合法端口透传', () => {
    expect(resolveCdpOptions({ biliDebugPort: 9555 }, USER_DATA).debugPort).toBe(9555)
    expect(resolveCdpOptions({ biliDebugPort: 1 }, USER_DATA).debugPort).toBe(1)
    expect(resolveCdpOptions({ biliDebugPort: 65535 }, USER_DATA).debugPort).toBe(65535)
  })

  it('非法端口回落到默认值', () => {
    for (const p of [0, -1, 65536, 1.5, NaN, undefined]) {
      expect(resolveCdpOptions({ biliDebugPort: p as number }, USER_DATA).debugPort)
        .toBe(DEFAULT_DEBUG_PORT)
    }
  })
})

describe('默认值本身的合理性', () => {
  it('默认可见范围是「仅自己可见」—— 隐私优先', () => {
    expect(DEFAULT_VISIBILITY).toBe('仅自己可见')
  })

  it('默认可见范围必须在白名单里', () => {
    expect(VISIBILITY_OPTIONS).toContain(DEFAULT_VISIBILITY)
  })

  it('白名单与 B站投稿页实际文案一致', () => {
    expect(VISIBILITY_OPTIONS).toEqual(['公开可见', '仅自己可见', '仅互关可见'])
  })
})
