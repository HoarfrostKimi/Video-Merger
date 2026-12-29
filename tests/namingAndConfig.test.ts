import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { genSessionBaseName, sanitizeFileNamePart } from '../src/shared/naming'
import { CONFIG_LIMITS } from '../src/shared/configRules'
import { getMobileHtml } from '../src/main/controlServer'

describe('统一文件命名与字符清洗', () => {
  it('正常场次生成 标题_日期_HHMMSS，不含非法字符与末尾点', () => {
    // 本地时间 2026-12-29 10:20:30
    const ts = new Date(2026, 11, 29, 10, 20, 30).getTime()
    const name = genSessionBaseName({ title: '测试:主播<>"/\\', date: '2026-12-29', startTimestamp: ts })
    expect(name).toMatch(/^测试_主播______?_2026-12-29_102030$|^测试.*_2026-12-29_102030$/)
    expect(name).not.toMatch(/[<>:"/\\|?*]/)
  })

  it('startTimestamp 为 0 / 负数 / NaN / undefined 时不产生 _080000 伪时间后缀', () => {
    for (const ts of [0, -1, NaN, undefined]) {
      const name = genSessionBaseName({ title: '主播', date: '未知日期', startTimestamp: ts as any })
      expect(name).toBe('主播_未知日期')
      expect(name).not.toContain('_080000')
    }
  })

  it('超长标题截断、末尾点空格去除，避免 Windows 路径超长失败', () => {
    expect(sanitizeFileNamePart('abc...   ')).toBe('abc')
    const longName = genSessionBaseName({ title: '长'.repeat(300), date: '2026-12-29', startTimestamp: 1 })
    expect(longName.length).toBeLessThanOrEqual(130)
  })

  it('手机端设置页数值上下限与共享 CONFIG_LIMITS 一致且内嵌脚本语法正确', () => {
    const html = getMobileHtml()
    expect(html).toContain(`max="${CONFIG_LIMITS.concurrency.max}"`)
    expect(html).toContain(`min="${CONFIG_LIMITS.maxIntervalHours.min}" max="${CONFIG_LIMITS.maxIntervalHours.max}"`)
    expect(html).toContain(`Math.min(${CONFIG_LIMITS.concurrency.max}`)
    const m = html.match(/<script>([\s\S]*?)<\/script>/)!
    expect(() => new Function(m[1])).not.toThrow()
  })

  it('两套 tsconfig 已正式开启 strict 且包含 src/shared', () => {
    for (const f of ['tsconfig.node.json', 'tsconfig.web.json']) {
      const text = readFileSync(resolve(process.cwd(), f), 'utf-8')
      expect(text).toContain('"strict": true')
      expect(text).toContain('src/shared/**/*')
    }
  })
})
