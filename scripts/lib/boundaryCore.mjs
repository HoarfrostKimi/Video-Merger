// scripts/lib/boundaryCore.mjs - 架构依赖方向检查纯逻辑（防 AI 为省事破坏 shared/renderer/extension 边界）
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, relative } from 'node:path'
import { posix } from 'node:path'
import { builtinModules } from 'node:module'

const BUILTINS = new Set(builtinModules)

/** 从源码中提取静态 import/export from 与动态 import() 的模块说明符 */
export function extractImportSpecifiers(srcText) {
  const specs = []
  const src = String(srcText).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  for (const m of src.matchAll(/(?:import|export)\s+[\s\S]*?\sfrom\s*['"]([^'"]+)['"]/g)) specs.push(m[1])
  for (const m of src.matchAll(/import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1])
  return specs
}

/** 对单个文件的导入列表判定是否违反架构边界；返回违规描述数组 */
export function checkImportBoundaries(relFilePath, specs) {
  const file = relFilePath.replace(/\\/g, '/')
  const errors = []

  for (const spec of specs) {
    if (file.startsWith('src/shared/')) {
      if (spec === 'electron' || spec.startsWith('node:') || BUILTINS.has(spec)) {
        errors.push(`${file} 违规引用了 ${spec}：src/shared 必须保持纯逻辑（renderer 也会加载），禁止 electron 与 Node 内置模块`)
      }
    }

    if (file.startsWith('src/renderer/')) {
      if (spec.startsWith('.')) {
        const resolved = posix.normalize(posix.join(posix.dirname(file), spec))
        if (resolved === 'src/main' || resolved.startsWith('src/main/') || resolved === 'src/preload' || resolved.startsWith('src/preload/')) {
          errors.push(`${file} 违规引用了 ${spec}：renderer 不得直接依赖 main/preload 内部模块，请通过 window.api IPC 或放到 src/shared`)
        }
      }
    }

    if (file.startsWith('bilibili-extension/src/')) {
      if (spec.startsWith('.')) {
        const resolved = posix.normalize(posix.join(posix.dirname(file), spec))
        if (!resolved.startsWith('bilibili-extension/src/')) {
          errors.push(`${file} 违规跨包引用 ${spec}：扩展构建必须自包含在 bilibili-extension/src 内`)
        }
      } else {
        errors.push(`${file} 违规引入 npm 裸包 ${spec}：MV3 扩展 content script 保持零 npm 运行时依赖（纯相对路径模块）`)
      }
    }
  }
  return errors
}

function collectSourceFiles(rootDir, dirRel) {
  const base = join(rootDir, dirRel)
  if (!existsSync(base)) return []
  const out = []
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(ts|tsx|js|mjs)$/.test(e.name) && !/\.d\.ts$/.test(e.name) && !e.name.endsWith('.client.js')) out.push(p)
    }
  }
  walk(base)
  return out
}

export function scanBoundaryViolations(rootDir) {
  const roots = ['src/shared', 'src/renderer', 'bilibili-extension/src']
  const files = roots.flatMap((r) => collectSourceFiles(rootDir, r))
  const violations = []
  for (const abs of files) {
    const rel = relative(rootDir, abs).replace(/\\/g, '/')
    const specs = extractImportSpecifiers(readFileSync(abs, 'utf-8'))
    violations.push(...checkImportBoundaries(rel, specs))
  }
  return { checkedFiles: files.length, violations }
}
