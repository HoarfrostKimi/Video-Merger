#!/usr/bin/env node
// scripts/gen-codemap.mjs - 生成/刷新根目录 CODEMAP.md（npm run map）
import { writeFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderCodeMap } from './lib/codemapCore.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function writeCodeMap(rootDir = ROOT) {
  const content = renderCodeMap(rootDir)
  const p = join(rootDir, 'CODEMAP.md')
  writeFileSync(p, content, 'utf-8')
  return { path: p, chars: content.length }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const r = writeCodeMap(ROOT)
  console.log(`[map] 已生成 CODEMAP.md（${r.chars} 字符）`)
}
