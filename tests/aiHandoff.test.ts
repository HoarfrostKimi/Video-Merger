import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { spawnSync } from 'node:child_process'
// @ts-expect-error 纯 JS 脚本测试
import { findInvalidDocPaths } from '../scripts/lib/checkCore.mjs'
// @ts-expect-error 纯 JS 脚本测试
import { parseAiContextArgs, buildContextPack } from '../scripts/lib/aiContextCore.mjs'

const root = resolve(__dirname, '..')

describe('AI 交接指南路径校验', () => {
  it('findInvalidDocPaths 能抓出文档里失效的源码/测试路径，忽略代码块与通配符', () => {
    const md = [
      '改逻辑去 `src/shared/naming.ts`，测试在 `tests/namingAndConfig.test.ts`。',
      '目录参考 `src/shared/`。',
      '坏路径 `src/does/not/exist.ts` 和 `tests/ghost.test.ts`。',
      '```ts\n// 代码块里的 "src/fake/in/block.ts" 不参与检查\n```',
      '通配符 `src/main/*.ts` 跳过',
    ].join('\n')
    const bad = findInvalidDocPaths(md, root)
    expect(bad).toEqual(['src/does/not/exist.ts', 'tests/ghost.test.ts'])
  })

  it('真实仓库的 AI-ONBOARDING.md 与 AGENTS.md 中所有行内路径引用都有效', () => {
    const ag = readFileSync(resolve(root, 'AGENTS.md'), 'utf-8')
    const ob = readFileSync(resolve(root, 'docs/AI-ONBOARDING.md'), 'utf-8')
    expect(findInvalidDocPaths(ag, root)).toEqual([])
    expect(findInvalidDocPaths(ob, root)).toEqual([])
  })
})

describe('ai:context 自包含交接包', () => {
  it('parseAiContextArgs 支持默认 full、--lite 和 --out 指定输出路径', () => {
    expect(parseAiContextArgs([])).toEqual({ mode: 'full', out: '', extraFiles: [] })
    expect(parseAiContextArgs(['--lite', '--out', 'D:/x/a.md', 'src/main/scan.ts'])).toEqual({
      mode: 'lite', out: 'D:/x/a.md', extraFiles: ['src/main/scan.ts'],
    })
    expect(parseAiContextArgs(['--out=D:/x/b.md'])).toEqual({ mode: 'full', out: 'D:/x/b.md', extraFiles: [] })
  })

  it('默认 full 交接包含 AGENTS/AI-ONBOARDING/CODEMAP 和核心模块全文；--out CLI 实测写盘成功', () => {
    const pack = buildContextPack({ rootDir: root, gitInfo: 'status', mode: 'full' })
    expect(pack.text).toContain('docs/AI-ONBOARDING.md 全文')
    expect(pack.text).toContain('`src/main/ffmpeg.ts`')
    expect(pack.text).toContain('function mergeVideos')
    expect(pack.approxTokens).toBeLessThan(120000) // 体积合理，主流模型可一次吃下

    const out = join(root, 'node_modules', '.cache', 'ai-handoff-test.md')
    const r = spawnSync(process.execPath, ['scripts/ai-context.mjs', '--out', out, 'src/shared/naming.ts'], { cwd: root, encoding: 'utf-8' })
    expect(r.status, r.stderr).toBe(0)
    expect(existsSync(out)).toBe(true)
    const written = readFileSync(out, 'utf-8')
    expect(written).toContain('## 6. 额外指定文件全文')
    expect(written).toContain('export function sanitizeFileNamePart')
  })
})
