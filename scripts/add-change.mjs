#!/usr/bin/env node
// scripts/add-change.mjs - 给 CHANGELOG.md 的 [Unreleased] 追加一条记录（AI 不需要手动编辑避免格式错）
// 用法：
//   npm run change -- "修复 CDP 封面上传"
//   npm run change -- 修复 "修复 CDP 封面上传"      （可选分类：安全 / 修复 / 功能 / 工程）
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appendUnreleasedEntry } from './lib/changelogCore.mjs'

export const KNOWN_CATEGORIES = ['安全', '修复', '功能', '工程', '测试', '文档', '构建', '工程与维护']

export function parseChangeArgs(argv) {
  const list = argv.filter((a) => !a.startsWith('--'))
  if (!list.length) return null
  if (list.length >= 2 && KNOWN_CATEGORIES.includes(list[0])) {
    return { category: list[0], text: list.slice(1).join(' ') }
  }
  return { category: undefined, text: list.join(' ') }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    const parsed = parseChangeArgs(process.argv.slice(2))
    if (!parsed) {
      console.error('用法: npm run change -- 修复 "具体变更说明"')
      process.exit(1)
    }
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const p = join(root, 'CHANGELOG.md')
    const next = appendUnreleasedEntry(readFileSync(p, 'utf-8'), parsed.text, parsed.category)
    writeFileSync(p, next, 'utf-8')
    console.log(`[change] 已记入 CHANGELOG [Unreleased]${parsed.category ? ' → ' + parsed.category : ''}: ${parsed.text}`)
  } catch (e) {
    console.error('[change] 失败:', e.message)
    process.exit(1)
  }
}
