// scripts/ai-context.mjs - 一键给任意云端 AI 生成「自包含项目交接包」单文件
// 用法：
//   npm run ai:context                          # 默认 full 模式：规则+上手速查+代码地图+核心模块全文，写入缓存目录
//   npm run ai:context -- --out "C:\Users\x\Desktop\交接包.md"   # 直接生成到桌面等指定位置，方便发给任何 AI
//   npm run ai:context -- --lite                # 速览模式：不打核心全文，只打核心入口前 80 行
//   npm run ai:context -- src/main/controlServer.ts            # 在默认基础上额外附上指定文件全文（白名单过滤）
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { buildContextPack, parseAiContextArgs } from './lib/aiContextCore.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function gitSnapshot() {
  const run = (args) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf-8' }).stdout || ''
  return run(['status', '-sb']) + '\n' + run(['log', '--oneline', '-8'])
}

function main() {
  const opts = parseAiContextArgs(process.argv.slice(2))
  const pack = buildContextPack({ rootDir: ROOT, extraFiles: opts.extraFiles, gitInfo: gitSnapshot(), mode: opts.mode })
  let outPath
  if (opts.out) {
    outPath = resolve(process.cwd(), opts.out)
    const dir = dirname(outPath)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  } else {
    const dir = join(ROOT, 'node_modules', '.cache', 'ai-context')
    mkdirSync(dir, { recursive: true })
    outPath = join(dir, `context-${new Date().toISOString().replace(/[:.]/g, '-')}.md`)
  }
  writeFileSync(outPath, pack.text, 'utf-8')
  console.log(`[ai:context] 交接包已生成: ${outPath}`)
  console.log(`[ai:context] 模式 ${opts.mode}，大小约 ${(pack.chars / 1024).toFixed(1)}K 字符（估算约 ${(pack.approxTokens / 1000).toFixed(0)}K tokens）`)
  console.log('[ai:context] 直接把这一个 .md 文件发给任何 AI（或粘贴全文），即可让对方快速了解整个项目并修改核心逻辑。')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
