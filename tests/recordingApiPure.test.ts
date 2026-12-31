import { describe, it, expect } from 'vitest'
import {
  PLATFORM_NAMES,
  PROVIDER_OPTIONS,
  PROVIDER_URLS,
  formatApiError,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRelative,
  parseQuickAddInputs,
  resolveMediaUrl,
} from '../src/renderer/src/components/recording/recordingApi'

describe('recordingApi 纯函数：resolveMediaUrl', () => {
  it('拼接回环基地址并消除多余斜杠', () => {
    expect(resolveMediaUrl('http://127.0.0.1:43123', '/api/x')).toBe('http://127.0.0.1:43123/api/x')
    expect(resolveMediaUrl('http://127.0.0.1:43123/', 'api/x')).toBe('http://127.0.0.1:43123/api/x')
  })

  it('已是绝对地址时原样返回；空相对路径返回空串', () => {
    expect(resolveMediaUrl('http://127.0.0.1:1', 'https://cdn.example.com/a.jpg')).toBe('https://cdn.example.com/a.jpg')
    expect(resolveMediaUrl('http://127.0.0.1:1', '')).toBe('')
  })
})

describe('recordingApi 纯函数：formatBytes', () => {
  it('0 / 空值 / 负数按 0 B 处理', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(null)).toBe('0 B')
    expect(formatBytes(undefined)).toBe('0 B')
    expect(formatBytes(-5)).toBe('0 B')
  })

  it('按 1024 进位，小于 100 保留一位小数，否则取整', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1024)).toBe('1.0 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(100 * 1024)).toBe('100 KB')
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe('3.0 GB')
  })
})

describe('recordingApi 纯函数：formatDuration', () => {
  it('非法值返回占位符', () => {
    expect(formatDuration(null)).toBe('—')
    expect(formatDuration(-1)).toBe('—')
    expect(formatDuration(Number.NaN)).toBe('—')
  })

  it('按秒 / 分秒 / 小时分钟格式化', () => {
    expect(formatDuration(45)).toBe('45 秒')
    expect(formatDuration(125)).toBe('2 分 05 秒')
    expect(formatDuration(3725)).toBe('1 小时 02 分')
  })
})

describe('recordingApi 纯函数：formatDateTime / formatRelative', () => {
  it('formatDateTime 输出本地时间，可切换是否带年份', () => {
    const ts = new Date(2026, 11, 31, 9, 5).getTime()
    expect(formatDateTime(ts)).toBe('12-31 09:05')
    expect(formatDateTime(ts, true)).toBe('2026-12-31 09:05')
    expect(formatDateTime(0)).toBe('—')
    expect(formatDateTime(Number.NaN)).toBe('—')
  })

  it('formatRelative 按距今跨度分档', () => {
    const now = Date.now()
    expect(formatRelative(null)).toBe('')
    expect(formatRelative(now - 10_000)).toBe('刚刚')
    expect(formatRelative(now - 5 * 60_000)).toBe('5 分钟前')
    expect(formatRelative(now - 2 * 3_600_000)).toBe('2 小时前')
    expect(formatRelative(now - 3 * 86_400_000)).toBe('3 天前')
  })
})

describe('recordingApi 纯函数：parseQuickAddInputs', () => {
  it('从整段分享文案提取直播链接，忽略前后文案', () => {
    const raw = '8.43 复制打开抖音，看看【某某的直播间】 https://live.douyin.com/888888 复制此链接'
    expect(parseQuickAddInputs(raw, 'DouYin')).toEqual(['https://live.douyin.com/888888'])
  })

  it('纯房间号按所选平台拼成链接，并能跨行批量解析', () => {
    expect(parseQuickAddInputs('123456\n654321', 'DouYin')).toEqual([
      'https://live.douyin.com/123456',
      'https://live.douyin.com/654321',
    ])
    expect(parseQuickAddInputs('100 200', 'Bilibili')).toEqual([
      'https://live.bilibili.com/100',
      'https://live.bilibili.com/200',
    ])
  })

  it('同一房间号去重，跳过日期碎片和空行', () => {
    const raw = '123456\n\n123456\n2026-12-31\n   '
    expect(parseQuickAddInputs(raw, 'DouYin')).toEqual(['https://live.douyin.com/123456'])
  })

  it('不带协议但含域名的输入补 https://', () => {
    expect(parseQuickAddInputs('live.douyin.com/222', 'DouYin')).toEqual(['https://live.douyin.com/222'])
  })

  it('未知平台回退为抖音链接模板', () => {
    expect(parseQuickAddInputs('555', 'Unknown')).toEqual(['https://live.douyin.com/555'])
  })
})

describe('recordingApi 纯函数：formatApiError 与平台常量', () => {
  it('优先取 error.message，否则返回调用方兜底文案', () => {
    expect(formatApiError(new Error('连接超时'), '操作失败')).toBe('连接超时')
    expect(formatApiError({ message: '   ' }, '操作失败')).toBe('操作失败')
    expect(formatApiError(null, '操作失败')).toBe('操作失败')
  })

  it('平台名与 URL 模板覆盖主流直播平台', () => {
    expect(PLATFORM_NAMES.DouYin).toBe('抖音')
    expect(PLATFORM_NAMES.Bilibili).toBe('哔哩哔哩')
    expect(PROVIDER_URLS.DouYin('42')).toBe('https://live.douyin.com/42')
    expect(PROVIDER_URLS.Bilibili('42')).toBe('https://live.bilibili.com/42')
    expect(PROVIDER_OPTIONS.map((o) => o.value)).toEqual(['DouYin', 'Bilibili', 'HuYa', 'DouYu'])
  })
})
