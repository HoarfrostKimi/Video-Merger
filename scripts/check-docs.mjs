#!/usr/bin/env node
// scripts/check-docs.mjs - 防“文档过时误导后来的 AI”自动检查（本地 npm test 跑静态部分；CI 加跑 --ci 检查更新日志同步）
import { readFileSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { validateChangelogStructure } from './lib/changelogCore.mjs'
import { renderCodeMap } from './lib/codemapCore.mjs'

const AI_POINTER_FILES = ['CLAUDE.md', 'GEMINI.md', '.cursorrules', '.github/copilot-instructions.md']
const AI_WORKFLOW_SCRIPTS = ['check:all', 'change', 'map', 'ai:context', 'verify:pack', 'update:local', 'release']

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const errors = []

function checkStatic() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'))
  if (!String(pkg.scripts.test || '').includes('check-docs.mjs')) {
    errors.push('package.json 的 npm test 脚本必须串联 scripts/check-docs.mjs，防止门禁被摘走')
  }

  // 1. CHANGELOG 结构
  const clPath = join(ROOT, 'CHANGELOG.md')
  if (!existsSync(clPath)) {
    errors.push('缺少根目录 CHANGELOG.md（每次改动需在 [Unreleased] 下记录）')
  } else {
    errors.push(...validateChangelogStructure(readFileSync(clPath, 'utf-8')))
  }

  // 2. AGENTS.md 与代码里的配置版本号一致（防止改了 configVersion 忘了同步行为文档）
  const migSrc = readFileSync(join(ROOT, 'src/shared/configMigrations.ts'), 'utf-8')
  const verMatch = /CURRENT_CONFIG_VERSION\s*=\s*(\d+)/.exec(migSrc)
  const agPath = join(ROOT, 'AGENTS.md')
  const ag = existsSync(agPath) ? readFileSync(agPath, 'utf-8') : ''
  if (!verMatch) errors.push('未能在 src/shared/configMigrations.ts 找到 CURRENT_CONFIG_VERSION 常量')
  else if (!ag.includes(`CURRENT_CONFIG_VERSION = ${verMatch[1]}`)) {
    errors.push(`AGENTS.md 未同步当前配置版本号（代码 CURRENT_CONFIG_VERSION = ${verMatch[1]}，请在 AGENTS.md 第 6 节同步更新）`)
  }

  // 3. CODEMAP 与当前源码保持新鲜（改了导出或首行职责必须 npm run map）
  const mapPath = join(ROOT, 'CODEMAP.md')
  const expectedMap = renderCodeMap(ROOT)
  if (!existsSync(mapPath)) errors.push('缺少自动生成的 CODEMAP.md，请运行 npm run map 生成')
  else if (readFileSync(mapPath, 'utf-8').replace(/\r\n/g, '\n') !== expectedMap.replace(/\r\n/g, '\n')) {
    errors.push('CODEMAP.md 已过期或与源码导出不一致，请运行 npm run map 更新后一起提交')
  }

  // 4. 各 AI 工具入口文件必须指向 AGENTS.md（禁止另起一套规则漂移）
  for (const rel of AI_POINTER_FILES) {
    const p = join(ROOT, rel)
    if (!existsSync(p)) errors.push(`缺少 AI 入口指针文件 ${rel}`)
    else if (!readFileSync(p, 'utf-8').includes('AGENTS.md')) errors.push(`${rel} 必须指向根目录 AGENTS.md，不能另写一套规则`)
  }

  // 5. AI 自助脚本在 package.json 与 AGENTS.md 双侧一致存在
  const agText = existsSync(agPath) ? readFileSync(agPath, 'utf-8') : ''
  for (const s of AI_WORKFLOW_SCRIPTS) {
    if (!pkg.scripts[s]) errors.push(`package.json 缺少 AI 自助脚本 ${s}`)
    if (!agText.includes(`npm run ${s}`)) errors.push(`AGENTS.md 未说明 AI 自助命令 npm run ${s}`)
  }

  // 6. 防已知过时误导文案回潮（与当前代码行为直接冲突的旧说法）
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf-8')
  const staleClaims = [
    ['Zustand', '当前项目未使用 Zustand（依赖已移除）'],
    ['永久删除，不进回收站', '自动清理已改为默认关闭并移入回收站'],
    ['自动永久删除', '自动清理已改为移入回收站'],
    ['outputFileName', 'outputFileName 配置键已删除'],
  ]
  for (const [needle, why] of staleClaims) {
    if (readme.includes(needle)) errors.push(`README.md 含过时说法「${needle}」：${why}`)
  }
}

function checkCiChangelogSync() {
  // 在 CI（有完整 git 历史 origin/master）检查：本次推送若改了 src/** 或 package.json，必须动过 CHANGELOG.md
  const baseRef = process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/master'
  const r = spawnSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], { cwd: ROOT, encoding: 'utf-8' })
  if (r.status !== 0) {
    console.warn('[check:docs] 无法获取与', baseRef, '的差异（跳过 --ci 差异检查）:', (r.stderr || '').trim())
    return
  }
  const changed = r.stdout.split(/\r?\n/).filter(Boolean)
  if (!changed.length) return
  const touchesCode = changed.some((f) => f.startsWith('src/') || f.startsWith('bilibili-extension/src/') || f === 'package.json')
  const touchedChangelog = changed.includes('CHANGELOG.md')
  if (touchesCode && !touchedChangelog) {
    errors.push('本次代码变更未同步更新 CHANGELOG.md（请在 [Unreleased] 下记录本次变更后再推送）')
  }
}

checkStatic()
if (process.argv.includes('--ci')) checkCiChangelogSync()

if (errors.length) {
  console.error('[check:docs] 文档一致性检查未通过：')
  for (const e of errors) console.error('  - ' + e)
  process.exit(1)
}
console.log('[check:docs] CHANGELOG 结构、配置版本同步与 README 准确性检查通过 ✓')
