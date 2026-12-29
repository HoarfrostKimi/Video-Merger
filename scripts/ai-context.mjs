#!/usr/bin/env node
// scripts/ai-context.mjs - 一键给网页端 AI 打包上下文（npm run ai:context [-- 文件1 文件2 ...]）
// 产物写到 node_modules/.cache/ai-context/（已被 git 忽略，绝不污染项目目录），白名单过滤密钥与本地配置。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { buildContextPack } from './lib/aiContextCore.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function gitSnapshot() {
  const run = (args) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf-8' }).stdout || ''
  return run(['status', '-sb']) + '\n' + run(['log', '--oneline', '-8'])
}

function main() {
  const extraFiles = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const pack = buildContextPack({ rootDir: ROOT, extraFiles, gitInfo: gitSnapshot() })
  const outDir = join(ROOT, 'node_modules', '.cache', 'ai-context')
  mkdirSync(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const outPath = join(outDir, `context-${stamp}.md`)
  writeFileSync(outPath, pack.text, 'utf-8')
  console.log(`[ai:context] 已生成上下文包: ${outPath}`)
  console.log(`[ai:context] 大小约 ${(pack.chars / 1024).toFixed(1)}K 字符（估算约 ${(pack.approxTokens / 1000).toFixed(0)}K tokens），额外全文文件 ${extraFiles.length} 个。`)
  console.log('[ai:context] 用法：把上面这个 .md 文件内容粘贴给任意云端 AI（ChatGPT/Claude/Gemini），或直接把文件发给支持上传的 AI。')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
