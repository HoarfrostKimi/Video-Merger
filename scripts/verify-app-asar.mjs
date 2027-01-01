// scripts/verify-app-asar.mjs - 校验打包产物 app.asar 包含必需运行时文件、不含杂项，且构建版本信息已注入
// 用法：先 npm run pack（或 check:all --pack 内部的 dist:raw），再 npm run verify:pack
import { readFileSync, existsSync, statSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const asar = require('@electron/asar')

function main() {
  const asarPath = join(ROOT, 'dist', 'win-unpacked', 'resources', 'app.asar')
  const unpackedRoot = asarPath + '.unpacked'
  if (!existsSync(asarPath)) throw new Error(`找不到 ${asarPath}，请先执行 npm run dist:raw（或合流入口 npm run pack）`)

  const files = asar.listPackage(asarPath).map((f) => f.replace(/\\/g, '/'))
  const has = (suffix) => files.some((f) => f.endsWith(suffix) || f.includes(suffix))
  const requiredInAsar = [
    'out/main/index.js',
    'out/preload/index.js',
    'out/renderer/index.html',
    // 手机端分段回放用的 FLV/TS 解码库：主进程运行时从 asar 内 node_modules 读取并下发
    'node_modules/mpegts.js/dist/mpegts.js',
  ]
  const missing = requiredInAsar.filter((s) => !has(s))
  if (missing.length) throw new Error(`app.asar 缺少运行时必需文件: ${missing.join(', ')}`)

  // 按 out/main/index.js 真实的外部 require 动态核对生产依赖（devDependency 已被内联 bundle 的不强求 node_modules）
  const builtin = new Set(require('node:module').builtinModules)
  const mainCode = readFileSync(join(ROOT, 'out/main/index.js'), 'utf-8')
  // ?raw 依赖若被 externalize 成运行时 require 必崩（Cannot find module '...?raw'）：打包前必须已被内联
  const rawRequires = [...mainCode.matchAll(/require\(["']([^"']+\?raw)["']\)/g)].map((m) => m[1])
  if (rawRequires.length) throw new Error(`out/main/index.js 残留未内联的 ?raw 依赖（运行时必崩）: ${rawRequires.join(', ')}`)
  const externalPkgs = new Set()
  for (const m of mainCode.matchAll(/require\(["']([^"']+)["']\)/g)) {
    const spec = m[1]
    if (spec === 'electron' || spec.startsWith('node:') || builtin.has(spec)) continue
    externalPkgs.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0])
  }
  for (const pkg of externalPkgs) {
    if (!has(`node_modules/${pkg}/`)) throw new Error(`主进程 bundle 依赖包 ${pkg} 未被打进 app.asar`)
  }

  // 必须落在 asarUnpack 里的外部文件
  const unpackedRequired = [
    'resources/icon.png',
    'resources/tray.png',
    'recording-console/server.js',
    'recording-console/src/config.js',
    'recording-console/src/media.js',
    'recorder-engine/build/recorder-engine.cjs',
    'node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe',
    'resources/bin/BililiveRecorder.Cli.exe',
    'resources/bin/mesio.exe',
  ]
  const missingUnpacked = unpackedRequired.filter((rel) => !existsSync(join(unpackedRoot, rel)))
  if (missingUnpacked.length) throw new Error(`app.asar.unpacked 缺少文件: ${missingUnpacked.join(', ')}`)

  // 白名单防杂质回归：项目顶层不应混入 tests/、docs/、src/、bilibili-extension、批处理脚本（不干预 node_modules 包自身的目录结构）
  const forbidden = files.filter((f) => {
    const norm = f.replace(/^\//, '')
    if (/\.pem$|\.crx$/.test(norm)) return true
    if (norm.startsWith('node_modules/')) return false
    return /^(tests|docs|src|deliverables|scripts)\//.test(norm) || /\.tsbuildinfo$/.test(norm) || /^(build\.(bat|sh)|electron-builder\.yml)$/.test(norm) || norm.includes('bilibili-extension/')
  })
  if (forbidden.length) throw new Error(`app.asar 混入了非运行时文件（白名单未生效？）: ${forbidden.slice(0, 10).join(', ')}`)

  // 构建信息已内联进主进程 bundle（不应残留未替换的 __APP_BUILD_INFO__ 裸标识符）
  const mainBundle = readFileSync(join(ROOT, 'out/main/index.js'), 'utf-8')
  if (mainBundle.includes('__APP_BUILD_INFO__')) throw new Error('out/main/index.js 仍残留未替换的 __APP_BUILD_INFO__ 标识符')
  const builtCommit = /\bcommit:\s*"([0-9a-z]{4,16})"/.exec(mainBundle)?.[1]
  if (!builtCommit) throw new Error('out/main/index.js 中未找到注入的 commit 字段')

  const installer = join(ROOT, 'dist', `video-merger-${JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version}-setup.exe`)
  const sizeMb = existsSync(installer) ? (statSync(installer).size / 1048576).toFixed(2) + ' MB' : '(未找到安装包)'
  console.log(`[verify:pack] 通过 ✓ asar 文件数=${files.length}，注入 commit=${builtCommit}，安装包=${sizeMb}`)
}

main()
