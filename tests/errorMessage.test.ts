import { describe, it, expect } from 'vitest'
import { getErrorMessage } from '../src/shared/errorMessage'

describe('getErrorMessage：把 unknown 异常转成可展示文案', () => {
  it('字符串异常去掉首尾空白后返回；空白字符串回落 fallback', () => {
    expect(getErrorMessage('  端口被占用  ')).toBe('端口被占用')
    expect(getErrorMessage('   ', '默认文案')).toBe('默认文案')
    expect(getErrorMessage('')).toBe('未知错误')
  })

  it('Error 实例与带 message 的普通对象返回其 message（去空白）', () => {
    expect(getErrorMessage(new Error('合并失败'))).toBe('合并失败')
    expect(getErrorMessage(new TypeError('出错'))).toBe('出错')
    expect(getErrorMessage({ message: '  带空白的消息 ' })).toBe('带空白的消息')
  })

  it('message 为空串 / 非字符串 / 对象没有 message 时回落 fallback，不读取不存在的字段', () => {
    expect(getErrorMessage(new Error(''))).toBe('未知错误')
    expect(getErrorMessage({ message: '' }, '回退')).toBe('回退')
    expect(getErrorMessage({ message: 42 }, '回退')).toBe('回退')
    expect(getErrorMessage({ code: 'EACCES' }, '回退')).toBe('回退')
  })

  it('null / undefined / 数字 / 布尔 / 数组均回落 fallback，默认 fallback 为「未知错误」', () => {
    expect(getErrorMessage(null)).toBe('未知错误')
    expect(getErrorMessage(undefined)).toBe('未知错误')
    expect(getErrorMessage(404)).toBe('未知错误')
    expect(getErrorMessage(false, '操作失败')).toBe('操作失败')
    expect(getErrorMessage(['err'], '操作失败')).toBe('操作失败')
  })
})
