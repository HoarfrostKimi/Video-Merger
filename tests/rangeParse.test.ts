import { describe, it, expect } from 'vitest'
import { parseRange } from '../src/main/httpUtils'

/**
 * Range 请求解析合同。
 * 回归背景：video-stream 直接 parseInt 请求头，NaN/越界会把异常抛进 createReadStream；
 * 后缀区间 bytes=-N 不支持；end 未钳制到文件大小。
 */

const SIZE = 1000

describe('parseRange', () => {
  it('无 Range 头 → null（整文件）', () => {
    expect(parseRange(undefined, SIZE)).toBeNull()
    expect(parseRange('', SIZE)).toBeNull()
  })

  it('标准区间 bytes=0-499', () => {
    expect(parseRange('bytes=0-499', SIZE)).toEqual({ start: 0, end: 499 })
  })

  it('开区间 bytes=500- → 到文件尾', () => {
    expect(parseRange('bytes=500-', SIZE)).toEqual({ start: 500, end: 999 })
  })

  it('后缀区间 bytes=-200 → 最后 200 字节', () => {
    expect(parseRange('bytes=-200', SIZE)).toEqual({ start: 800, end: 999 })
  })

  it('后缀长度超过文件 → 从 0 开始', () => {
    expect(parseRange('bytes=-5000', SIZE)).toEqual({ start: 0, end: 999 })
  })

  it('end 越界 → 钳制到 fileSize-1', () => {
    expect(parseRange('bytes=900-5000', SIZE)).toEqual({ start: 900, end: 999 })
  })

  it('非法输入 → invalid（调用方回 416）', () => {
    expect(parseRange('bytes=abc-500', SIZE)).toBe('invalid')
    expect(parseRange('bytes=-', SIZE)).toBe('invalid')
    expect(parseRange('bytes=1000-', SIZE)).toBe('invalid') // start 越界
    expect(parseRange('bytes=500-400', SIZE)).toBe('invalid') // end < start
    expect(parseRange('bytes=-0', SIZE)).toBe('invalid')
    expect(parseRange('bytes=0-1,5-6', SIZE)).toBe('invalid') // 多区间不支持
    expect(parseRange('items=0-1', SIZE)).toBe('invalid')
  })

  it('空文件 → invalid', () => {
    expect(parseRange('bytes=0-', 0)).toBe('invalid')
  })
})