import { describe, it, expect } from 'vitest'
// @ts-expect-error 纯 JS 模块测试
import { rolloverUnreleased, validateChangelogStructure } from '../scripts/lib/changelogCore.mjs'

const SAMPLE = `# CHANGELOG

> 维护说明头保留不动

## [Unreleased]

<!-- 模板注释 -->

### 修复
- 修复封面按钮点不到（commit abc）

## 2026-12-29（历史大修）

- 修了安全与稳定性问题
`

describe('CHANGELOG 结构校验与自动归档', () => {
  it('模板自带结构合法', () => {
    expect(validateChangelogStructure(SAMPLE)).toEqual([])
  })

  it('rolloverUnreleased 把 Unreleased 内容（不含 HTML 注释）归档为带日期版本小节，重置 Unreleased 并保留历史', () => {
    const next = rolloverUnreleased(SAMPLE, 'v1.0.1', '2026-12-30')
    expect(validateChangelogStructure(next)).toEqual([])
    expect(next.indexOf('## [Unreleased]')).toBeLessThan(next.indexOf('## [v1.0.1] - 2026-12-30'))
    expect(next.indexOf('## [v1.0.1] - 2026-12-30')).toBeLessThan(next.indexOf('## 2026-12-29'))
    expect(next).toContain('- 修复封面按钮点不到（commit abc）')
    expect(next).toContain('- 修了安全与稳定性问题')
    expect(next).toContain('> 维护说明头保留不动')
    // 归档后的 [Unreleased] 不能再包含刚归档的那条记录
    const unrelBlock = next.slice(next.indexOf('## [Unreleased]'), next.indexOf('## [v1.0.1]'))
    expect(unrelBlock).not.toContain('修复封面按钮')
  })

  it('Unreleased 为空（只有注释）时拒绝归档发版', () => {
    const emptyMd = '# C\n\n## [Unreleased]\n\n<!-- 注释 -->\n\n## 2026-12-29\n\n- 旧记录\n'
    expect(() => rolloverUnreleased(emptyMd, 'v1.0.1', '2026-12-30')).toThrow(/还没有填写/)
  })

  it('非法 tag / 日期与坏结构被拦截', () => {
    expect(() => rolloverUnreleased(SAMPLE, 'bad-tag', '2026-12-30')).toThrow(/tag 格式不合法/)
    expect(() => rolloverUnreleased(SAMPLE, 'v1.0.1', '2026/12/30')).toThrow(/日期格式不合法/)
    expect(validateChangelogStructure('# X\n\n## [Unreleased]\n\n## 乱写标题\n\n- a\n').length).toBeGreaterThan(0)
    expect(validateChangelogStructure('# X\n\n## [v1.0.0] - 2026-12-01\n\n## [Unreleased]\n').length).toBeGreaterThan(0)
  })
})
