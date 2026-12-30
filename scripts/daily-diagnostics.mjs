// daily-diagnostics.mjs - 打印最近一份每日故障报告（供 AI 维护时直接读取）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dateArg = process.argv.slice(2).find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a))

const dirs = [
  path.join(root, 'user-data', 'diagnostics', 'daily'),
  process.env.APPDATA ? path.join(process.env.APPDATA, 'video-merger', 'diagnostics', 'daily') : '',
].filter(Boolean)

const candidates = []
for (const dir of dirs) {
  if (!fs.existsSync(dir)) continue
  for (const name of fs.readdirSync(dir)) {
    if (!/^\d{4}-\d{2}-\d{2}\.md$/.test(name)) continue
    if (dateArg && name !== `${dateArg}.md`) continue
    const full = path.join(dir, name)
    try {
      candidates.push({ full, mtime: fs.statSync(full).mtimeMs })
    } catch { /* ignore */ }
  }
}

if (candidates.length === 0) {
  console.log(dateArg ? `[maintenance] 找不到 ${dateArg} 的故障报告。` : '[maintenance] 还没有生成过每日故障报告。')
  process.exit(0)
}

candidates.sort((a, b) => b.mtime - a.mtime)
const latest = candidates[0]
console.log(`[maintenance] 报告文件：${latest.full}\n`)
console.log(fs.readFileSync(latest.full, 'utf-8'))