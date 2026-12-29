import { describe, it, expect, vi } from 'vitest'

// 直接测生产代码 src/main/scan.ts 的 parseFileName（不再在测试里自抄一份假函数）
vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP || '/tmp' }
}))

import { parseFileName } from '../src/main/scan'

describe('parseFileName 生产函数', () => {
  it('标准格式文件名 - 应正确提取日期、时间和标题', () => {
    const result = parseFileName('2024-06-15 14-30-00-123 英雄联盟直播.flv')
    expect(result.date).toBe('2024-06-15')
    expect(result.time).toBe('14-30-00-123')
    expect(result.title).toBe('英雄联盟直播')
  })

  it('标准格式 - 标题包含多个空格', () => {
    expect(parseFileName('2024-01-01 00-00-00-000 测试  标题  带空格.flv').title).toBe('测试  标题  带空格')
  })

  it('支持 .FLV 大写与 .m4s/.blv 扩展名剥离', () => {
    expect(parseFileName('2024-03-20 10-15-30-500 测试直播.FLV').title).toBe('测试直播')
    expect(parseFileName('2024-03-20 10-15-30-500 录播.m4s').title).toBe('录播')
    expect(parseFileName('2024-03-20 10-15-30-500 录播.blv').title).toBe('录播')
  })

  it('自动剥离 _PART001 后缀使分片归到同一场标题', () => {
    expect(parseFileName('2024-06-15 14-30-00-123 英雄联盟直播_PART002.flv')).toEqual({
      date: '2024-06-15',
      time: '14-30-00-123',
      title: '英雄联盟直播',
    })
  })

  it('非标准格式 - 应返回未知日期和未知时间', () => {
    expect(parseFileName('random_file.flv')).toEqual({ date: '未知日期', time: '未知时间', title: 'random_file' })
    expect(parseFileName('no_extension').title).toBe('no_extension')
  })

  it('空标题（只有日期和时间）走未匹配回退', () => {
    expect(parseFileName('2024-01-01 12-00-00-000')).toEqual({
      date: '未知日期',
      time: '未知时间',
      title: '2024-01-01 12-00-00-000',
    })
  })

  it('中文与特殊字符标题保留', () => {
    expect(parseFileName('2024-12-25 20-00-00-999 圣诞节特别直播.flv').title).toBe('圣诞节特别直播')
    expect(parseFileName('2024-05-01 08-30-00-100 【直播】游戏&娱乐~第3期.flv').title).toBe('【直播】游戏&娱乐~第3期')
  })
})
