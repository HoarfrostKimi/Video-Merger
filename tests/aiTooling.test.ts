import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
// @ts-expect-error 纯 JS 脚本直接导入测试
import { appendUnreleasedEntry, validateChangelogStructure } from '../scripts/lib/changelogCore.mjs'
// @ts-expect-error 纯 JS 脚本
import { parseChangeArgs } from '../scripts/add-change.mjs'
// @ts-expect-error 纯 JS 脚本
import { extractErrorTail, formatCheckSummary, validateWorkflowDoc } from '../scripts/lib/checkCore.mjs'
// @ts-expect-error 纯 JS 脚本
import { buildCheckSteps } from '../scripts/check-all.mjs'

const root = resolve(__dirname, '..')

describe('appendUnreleasedEntry 自动写更新日志', () => {
  const base = '# C\n\n## [Unreleased]\n\n<!-- 注释 -->\n\n### 修复\n\n- 旧条目\n\n### 功能\n\n- 旧功能\n\n## 2026-12-29\n\n- 历史\n'

  it('带分类时归入对应 ### 小节末尾，保持校验通过', () => {
    const next = appendUnreleasedEntry(base, '修复新 bug', '修复')
    expect(validateChangelogStructure(next)).toEqual([])
    const fixBlock = next.slice(next.indexOf('### 修复'), next.indexOf('### 功能'))
    expect(fixBlock).toContain('- 旧条目\n- 修复新 bug')
  })

  it('新分类不存在时自动创建小节；支持「工程」别名映射为「工程与维护」', () => {
    const next = appendUnreleasedEntry(base, '加了 CI', '工程')
    expect(validateChangelogStructure(next)).toEqual([])
    expect(next).toContain('### 工程与维护')
    expect(next).toContain('- 加了 CI')
  })

  it('去掉前缀 "- " 并压缩换行，拒绝空字符串与未知分类', () => {
    const next = appendUnreleasedEntry(base, '-  多行\n  说明')
    expect(next).toContain('- 多行 说明')
    expect(() => appendUnreleasedEntry(base, '   ')).toThrow(/不能为空/)
    expect(() => appendUnreleasedEntry(base, 'x', '不存在的分类')).toThrow(/未知更新分类/)
  })

  it('parseChangeArgs 支持「分类 + 说明」和纯说明两种写法', () => {
    expect(parseChangeArgs(['修复', '封面问题'])).toEqual({ category: '修复', text: '封面问题' })
    expect(parseChangeArgs(['修复了', '封面问题'])).toEqual({ category: undefined, text: '修复了 封面问题' })
    expect(parseChangeArgs([])).toBeNull()
  })

  it('run-vitest 包装在小写盘 cwd 下也能正常启动 Vitest（防 reading config 回归）', () => {
    const lowerDriveRoot = root.replace(/^D:/i, (m) => m.toLowerCase())
    const r = spawnSync(process.execPath, ['scripts/run-vitest.mjs', '--version'], { cwd: lowerDriveRoot, encoding: 'utf-8' })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('vitest')
  })
})

describe('check:all 错误摘要与 JSON 模式', () => {
  it('extractErrorTail 优先提取 TS/断言错误行并截断到上限', () => {
    const log = ['line1', 'line2', 'src/a.ts(3,1): error TS2304: Cannot find name x', 'context here', 'PASS noise'].join('\n')
    const tail = extractErrorTail(log, 10)
    expect(tail).toContain('error TS2304')
    expect(tail).not.toContain('PASS noise')
  })

  it('formatCheckSummary 正确汇总 PASS/FAIL 与总体 ok', () => {
    const okR = formatCheckSummary([
      { name: 'A', ok: true, durationMs: 1200, exitCode: 0 },
      { name: 'B', ok: true, durationMs: 300, exitCode: 0 },
    ])
    expect(okR.ok).toBe(true)
    const badR = formatCheckSummary([{ name: 'A', ok: false, durationMs: 100, exitCode: 1 }])
    expect(badR.ok).toBe(false)
    expect(badR.summary).toContain('FAIL  A')
  })

  it('buildCheckSteps 默认 7 步含依赖边界、类型检查、Vitest、构建与一致性检查；--pack 增加安装包步骤', () => {
    expect(buildCheckSteps().length).toBe(7)
    expect(buildCheckSteps({ pack: true }).length).toBe(9)
  })

  it('check-all.mjs --json --list 输出计划 JSON 但不执行子门禁（避免单测嵌套递归）', () => {
    const r = spawnSync(process.execPath, ['scripts/check-all.mjs', '--json', '--list'], { cwd: root, encoding: 'utf-8' })
    expect(r.status).toBe(0)
    const data = JSON.parse(r.stdout)
    expect(data.steps.length).toBe(7)
    expect(data.steps.join(',')).toContain('strict 类型检查')
  })

  it('validateWorkflowDoc 拦截 "with:/n" 这类非法键和缺 run/uses 的 step，放行正常 workflow', () => {
    const bad = { name: 'CI', jobs: { j: { 'runs-on': 'windows-latest', steps: [{ name: 'c', uses: 'actions/checkout@v4', 'with:/n': 'x' }, { name: 'empty' }] } } }
    const errs = validateWorkflowDoc(bad)
    expect(errs.some((e: string) => e.includes('"with:/n"'))).toBe(true)
    expect(errs.some((e: string) => e.includes('既没有 uses 也没有 run'))).toBe(true)
    expect(validateWorkflowDoc({ name: 'CI', jobs: { j: { 'runs-on': 'windows-latest', steps: [{ run: 'npm test' }] } } })).toEqual([])
  })
})
