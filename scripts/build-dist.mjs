// scripts/build-dist.mjs - 纯本地 NSIS 安装包打包（不联网上传、不走 npx 解析、自动关闭代码签名与 CI 发布探测）
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { runCommand } from './lib/runCommand.mjs'

const require = createRequire(import.meta.url)
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const node = process.execPath
const ebPkgDir = dirname(require.resolve('electron-builder/package.json'))
const ebBinRel = require('electron-builder/package.json').bin['electron-builder']

function main() {
  runCommand(node, ['node_modules/electron-vite/bin/electron-vite.js', 'build'], { cwd: ROOT, cleanCi: true })
  runCommand(node, [join(ebPkgDir, ebBinRel), '--config', 'electron-builder.yml'], { cwd: ROOT, cleanCi: true })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (e) { console.error('[dist] 打包失败:', e.message); process.exit(1) }
}
