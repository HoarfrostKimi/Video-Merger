import { describe, it, expect } from 'vitest'
import { resolve } from 'node:path'
// @ts-expect-error 纯 JS 脚本测试
import { extractImportSpecifiers, checkImportBoundaries, scanBoundaryViolations } from '../scripts/lib/boundaryCore.mjs'

const root = resolve(__dirname, '..')

describe('架构依赖方向门禁', () => {
  it('当前仓库 shared / renderer / extension 实际代码 0 违规', () => {
    const r = scanBoundaryViolations(root)
    expect(r.checkedFiles).toBeGreaterThan(25)
    expect(r.violations).toEqual([])
  })

  it('shared 禁止 import electron / fs / node:*，但允许纯函数与其他 shared 模块', () => {
    expect(checkImportBoundaries('src/shared/naming.ts', ['electron'])).toHaveLength(1)
    expect(checkImportBoundaries('src/shared/naming.ts', ['fs'])).toHaveLength(1)
    expect(checkImportBoundaries('src/shared/naming.ts', ['node:path'])).toHaveLength(1)
    expect(checkImportBoundaries('src/shared/naming.ts', ['./configRules'])).toEqual([])
  })

  it('renderer 禁止相对路径引用 src/main 或 src/preload（包括类型 import）', () => {
    expect(checkImportBoundaries('src/renderer/src/pages/Home.tsx', ['../../../main/config'])).toHaveLength(1)
    expect(checkImportBoundaries('src/renderer/src/pages/Home.tsx', ['../../../preload/index'])).toHaveLength(1)
    expect(checkImportBoundaries('src/renderer/src/pages/Home.tsx', ['../../../shared/naming'])).toEqual([])
  })

  it('扩展禁止跨出自身 src 引用主仓代码或引入 npm 裸包，允许内部相对引用', () => {
    expect(checkImportBoundaries('bilibili-extension/src/content/flow.js', ['../../../../src/shared/naming'])).toHaveLength(1)
    expect(checkImportBoundaries('bilibili-extension/src/content/flow.js', ['lodash'])).toHaveLength(1)
    expect(checkImportBoundaries('bilibili-extension/src/content/flow.js', ['./core/wait.js', '../config.js'])).toEqual([])
  })

  it('extractImportSpecifiers 覆盖静态、export from 与动态 import，忽略注释中的例子', () => {
    const src = "import { a } from './x'\nexport { b } from '../y'\nconst p = import('./z.js')\n// import bad from 'electron'\n"
    expect(extractImportSpecifiers(src).sort()).toEqual(['../y', './x', './z.js'])
  })
})
