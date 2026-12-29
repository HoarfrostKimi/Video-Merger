#!/usr/bin/env node
// scripts/run-vitest.mjs - Vitest 统一启动包装：消除 Windows 盘符大小写导致的两份 @vitest/runner 实例坑
// 背景：Bash 工具 cwd 可能是小写 d:\...，直接 node node_modules/vitest/vitest.mjs 会把 runner chunk 挂在 file:///d:/ 下，
// 而测试源码经 realpath 解析在 file:///D:/ 下，两者各持有一份 runner 闭包导致全部用例报 reading 'config'。
// 本脚本固定 realpath 大写根目录，并用规范 file:///D:/ URL 作为入口启动 Vitest，任何 cwd 下执行都稳定。
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

export function getCanonicalRoot(fromFileUrl) {
  return realpathSync.native(resolve(dirname(fileURLToPath(fromFileUrl)), '..'))
}

function main() {
  const root = getCanonicalRoot(import.meta.url)
  const entryPath = join(root, 'node_modules', 'vitest', 'vitest.mjs')
  const r = spawnSync(process.execPath, [entryPath, ...process.argv.slice(2)], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env },
  })
  if (r.error) {
    console.error('[run-vitest] 启动失败:', r.error.message)
    process.exit(1)
  }
  process.exit(r.status === null ? 1 : r.status)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
