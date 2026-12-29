// scripts/check-extension-dist.mjs - 校验 bilibili-extension/dist/content.js 与当前源码构建结果一致
// 用法：
//   node scripts/check-extension-dist.mjs          # 只读比对，不一致退出码 1
//   node scripts/check-extension-dist.mjs --write  # 按最新源码重建并写回 dist/content.js
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { buildOptions, EXT_DIR } from '../bilibili-extension/esbuild.config.mjs'

const require = createRequire(join(EXT_DIR, 'package.json'))
const { build } = require('esbuild')

const normalize = (s) => s.replace(/\r\n/g, '\n')

async function main() {
  const writeMode = process.argv.includes('--write')
  const outFile = join(EXT_DIR, 'dist', 'content.js')
  const result = await build({ ...buildOptions, write: false, logLevel: 'silent' })
  const out = (result.outputFiles || []).find((f) => f.path.replace(/\\/g, '/').endsWith('dist/content.js')) || result.outputFiles?.[0]
  if (!out || !out.text) {
    console.error('[check-extension] 构建未产生 dist/content.js 输出')
    process.exit(1)
  }
  const expected = normalize(out.text)
  const actual = existsSync(outFile) ? normalize(readFileSync(outFile, 'utf8')) : ''

  if (actual === expected) {
    console.log('[check-extension] dist/content.js 与源码构建结果一致 ✓')
    return
  }

  if (writeMode) {
    writeFileSync(outFile, out.text, 'utf8')
    console.log('[check-extension] 已按最新源码重建并写入 dist/content.js ✓')
    return
  }

  console.error('[check-extension] dist/content.js 过期或与源码不一致！请执行 npm run build:extension 后重新提交 dist/content.js。')
  process.exit(1)
}

main().catch((err) => {
  console.error('[check-extension] 校验失败:', err && err.message ? err.message : err)
  process.exit(1)
})
