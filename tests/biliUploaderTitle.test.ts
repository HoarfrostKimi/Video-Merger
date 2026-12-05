import { describe, it, expect } from 'vitest'
import { parseTitle, cleanTitle } from '../src/main/biliUploader/uploader'

describe('parseTitle（与旧方案 title.js 行为对齐）', () => {
  it('剥离前置日期并前置回标题', () => {
    expect(parseTitle('2026-10-29_某某直播_合并版.mp4')).toBe('2026-10-29 某某直播')
  })

  it('无日期时只返回清理后的标题', () => {
    expect(parseTitle('某某直播_合并版.mp4')).toBe('某某直播')
  })

  it('文件名本身就是「日期_合并版」时不重复拼日期，原样返回', () => {
    // 剥完日期与合并版后标题为空 → cleanTitle 回退原名，此时 title === name，不拼日期
    expect(parseTitle('2026-10-29_合并版.mp4')).toBe('2026-10-29_合并版')
  })

  it('保留文件名里的日期（后置日期也被剥掉再前置）', () => {
    expect(parseTitle('某某直播_2026-10-29.mp4')).toBe('2026-10-29 某某直播')
  })

  it('下划线分隔的日期同样识别', () => {
    expect(parseTitle('2026_10_29_某某直播.mp4')).toBe('2026-10-29 某某直播')
  })

  it('多个合并版后缀全部剥离', () => {
    expect(parseTitle('某某直播_合并版_合并版.mp4')).toBe('某某直播')
  })

  it('空标题回退到原文件名（去扩展名）', () => {
    expect(parseTitle('合并版.mp4')).toBe('合并版')
  })
})

describe('cleanTitle', () => {
  it('去掉前后日期与合并版后缀', () => {
    expect(cleanTitle('2026-10-29_某某直播_合并版.mp4')).toBe('某某直播')
  })

  it('无任何可剥内容时返回原名', () => {
    expect(cleanTitle('abc.mp4')).toBe('abc')
  })
})
