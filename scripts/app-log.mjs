// app-log.mjs - 打印主进程运行日志尾部（userData/logs/app-YYYY-MM-DD*.log；供 AI 或人工排障）
// 用法：npm run logs:app [-- YYYY-MM-DD] [-- 行数]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const dateArg = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a))
const tailArg = args.find((a) => /^\d+$/.test(a))
const tailLines = tailArg ? Math.max(1, Math.min(2000, Number(tailArg))) : 120

const dirs = [
  path.join(root, 'user-data', 'logs'),
  process.env.APPDATA ? path.join(process.env.APPDATA, 'video-merger', 'logs') : '',
].filter(Boolean)

const candidates = []
for (const dir of dirs) {
  if (!fs.existsSync(dir)) continue
  for (const name of fs.readdirSync(dir)) {
    const m = /^app-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/.exec(name)
    if (!m) continue
    if (dateArg && m[1] !== dateArg) continue
    const full = path.join(dir, name)
    try {
      candidates.push({ full, date: m[1], seq: m[2] ? Number(m[2]) : 0, mtime: fs.statSync(full).mtimeMs })
    } catch {
      /* ignore */
    }
  }
}

if (candidates.length === 0) {
  console.log(dateArg ? `[logs] 找不到 ${dateArg} 的主进程日志。` : '[logs] 还没有主进程运行日志。')
  process.exit(0)
}

// 同一天可能按大小轮转出多个序号文件：取最新一天，该天文件按序号拼起来再看尾部
const latestDate = candidates.map((c) => c.date).sort().pop()
const list = candidates.filter((c) => c.date === latestDate).sort((a, b) => a.seq - b.seq)
const lines = []
for (const item of list) {
  const text = fs.readFileSync(item.full, 'utf-8')
  for (const line of text.split(/\r?\n/)) lines.push(line)
}
const tail = lines.filter((l, i) => i < lines.length - 1 || l !== '').slice(-tailLines)
console.log(`[logs] 主进程日志 ${latestDate}（${list.length} 个文件，显示最后 ${tail.length} 行）：\n`)
console.log(tail.join('\n'))
