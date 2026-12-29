// scripts/check-boundaries.mjs - 架构依赖方向门禁（npm run check:boundaries，同时接入 npm test 与 check:all）
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanBoundaryViolations } from './lib/boundaryCore.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { checkedFiles, violations } = scanBoundaryViolations(ROOT)

if (violations.length) {
  console.error(`[check:boundaries] 发现 ${violations.length} 处依赖方向违规：`)
  for (const v of violations) console.error('  - ' + v)
  process.exit(1)
}
console.log(`[check:boundaries] 依赖边界检查通过（共检查 ${checkedFiles} 个文件，0 违规）✓`)
