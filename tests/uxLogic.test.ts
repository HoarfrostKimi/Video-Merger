import { describe, it, expect } from 'vitest'
import { filterByTitleOrDate } from '../src/shared/groupFilter'
import { computeHiddenKeysAfterRestore, genSessionBaseName } from '../src/shared/naming'
import { getMobileHtml } from '../src/main/controlServer'

describe('搜索筛选与恢复排除纯逻辑', () => {
  const items = [
    { key: '1', title: '主播A', date: '2026-12-28' },
    { key: '2', title: '主播B', date: '2026-12-29' },
    { key: '3', title: 'Other', date: '2026-12-28' }
  ]

  it('filterByTitleOrDate 按标题/日期大小写不敏感过滤', () => {
    expect(filterByTitleOrDate(items, '主播').map((x) => x.key)).toEqual(['1', '2'])
    expect(filterByTitleOrDate(items, 'other').map((x) => x.key)).toEqual(['3'])
    expect(filterByTitleOrDate(items, ' 12-28 ').map((x) => x.key)).toEqual(['1', '3'])
    expect(filterByTitleOrDate(items, '').length).toBe(3)
  })

  it('恢复单场不误放开同一天其他场次（旧宽排除键自动展开保留）', () => {
    const hiddenItems = [
      { key: '2026-12-28_A_100000', date: '2026-12-28', title: 'A' },
      { key: '2026-12-28_A_200000', date: '2026-12-28', title: 'A' },
      { key: '2026-12-28_B_110000', date: '2026-12-28', title: 'B' }
    ]
    const oldKeys = ['2026-12-28_A', '2026-12-28_B_110000']
    const next = computeHiddenKeysAfterRestore(oldKeys, '2026-12-28_A_100000', hiddenItems)
    expect(next).not.toContain('2026-12-28_A') // 宽 key 已展开
    expect(next).not.toContain('2026-12-28_A_100000') // 目标场次已恢复
    expect(next).toContain('2026-12-28_A_200000') // 同主播同日另一场仍保持排除
    expect(next).toContain('2026-12-28_B_110000')
  })
})

describe('手机端单合并二次确认', () => {
  it('doMergeByKey 在发请求前包含 confirm 确认，内嵌脚本语法有效', () => {
    const html = getMobileHtml()
    const idx = html.indexOf('async function doMergeByKey(key)')
    const block = html.slice(idx, idx + 650)
    expect(block.indexOf('confirm(')).toBeGreaterThan(0)
    expect(block.indexOf('confirm(')).toBeLessThan(block.indexOf("api('POST', '/api/merge'"))
    expect(() => new Function(html.match(/<script>([\s\S]*?)<\/script>/)![1])).not.toThrow()
  })

  it('统一命名基础名函数可用于任意标题来源', () => {
    expect(genSessionBaseName({ title: 'x', date: '2026-01-01' })).toBe('x_2026-01-01')
  })
})
