// scripts/check-all.mjs - AI 一站式自检门禁（一条命令跑完所有质量门禁，不依赖人手工看多个日志）
// 用法：
//   npm run check:all              # 跑完所有门禁；失败项自动提取关键错误行打印
//   npm run check:all -- --pack    # 追加裸打包(dist:raw) + verify:pack；pack/dist 合流入口内部复用本模式
//   npm run check:all -- --json    # 输出纯 JSON 结果到 stdout（日志写到 node_modules/.cache/ai-check/）
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractErrorTail, formatCheckSummary } from './lib/checkCore.mjs'

export function buildCheckSteps({ pack = false } = {}) {
  const node = process.execPath
  const steps = [
    { name: '扩展 dist 与源码一致性', command: node, args: ['scripts/check-extension-dist.mjs'] },
    { name: '文档与 CHANGELOG 一致性', command: node, args: ['scripts/check-docs.mjs'] },
    { name: '架构依赖方向检查', command: node, args: ['scripts/check-boundaries.mjs'] },
    { name: 'ESLint 静态检查（any / React Hooks）', command: node, args: ['node_modules/eslint/bin/eslint.js', 'src', 'tests'] },
    { name: 'strict 类型检查 (tsconfig.node)', command: node, args: ['node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.node.json'] },
    { name: 'strict 类型检查 (tsconfig.web)', command: node, args: ['node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.web.json'] },
    { name: 'Vitest 全量单元与集成测试', command: node, args: ['scripts/run-vitest.mjs', 'run'] },
    { name: '内置录播控制台回归测试', command: node, args: ['--test', 'recording-console/test/*.test.js'] },
    { name: '内置录制引擎回归测试', command: node, args: ['--test', 'recorder-engine/test/*.test.cjs'] },
    { name: 'electron-vite 生产构建', command: node, args: ['node_modules/electron-vite/bin/electron-vite.js', 'build'] },
  ]
  if (pack) {
    // 裸打包直接调 build-dist.mjs（dist:raw）；禁止回环调 npm run dist/pack，避免门禁递归
    steps.push({
      name: 'NSIS 安装包打包',
      command: node,
      args: ['scripts/build-dist.mjs'],
      env: { cleanCi: true },
    })
    steps.push({ name: '打包产物白名单与依赖校验', command: node, args: ['scripts/verify-app-asar.mjs'] })
  }
  return steps
}

function runOne(step, logDir, canonicalRoot) {
  const start = Date.now()
  const env = { ...process.env, ...(step.env || {}) }
  if (env.__DELETE_CI__ || step.env?.cleanCi) delete env.CI
  delete env.__DELETE_CI__
  // 本地打包门禁保持 CI 未定义（避免 electron-builder 去发布 GitHub Release）
  if (step.name === 'NSIS 安装包打包') delete env.CI
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'

  const r = spawnSync(step.command, step.args, {
    cwd: canonicalRoot,
    encoding: 'utf-8',
    maxBuffer: 60 * 1024 * 1024,
    env,
  })
  const out = (r.stdout || '') + (r.stderr || '')
  const logFile = join(logDir, `${String(step.name).replace(/[^\w一-龥-]+/g, '_')}.log`)
  writeFileSync(logFile, out, 'utf-8')
  return {
    name: step.name,
    ok: r.status === 0,
    exitCode: r.status === null ? -1 : r.status,
    durationMs: Date.now() - start,
    logFile,
    tail: r.status === 0 ? '' : extractErrorTail(out),
  }
}

function main() {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  const listOnly = args.includes('--list')
  const pack = args.includes('--pack')
  if (listOnly) {
    const steps = buildCheckSteps({ pack }).map((s) => s.name)
    process.stdout.write(asJson ? JSON.stringify({ steps }) + '\n' : steps.join('\n') + '\n')
    process.exit(0)
  }
  const canonicalRoot = realpathSync.native(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
  const logDir = join(canonicalRoot, 'node_modules', '.cache', 'ai-check')
  mkdirSync(logDir, { recursive: true })

  const start = Date.now()
  const results = []
  let buildFailed = false
  for (const step of buildCheckSteps({ pack })) {
    if (buildFailed && (step.name.includes('安装包') || step.name.includes('打包产物'))) {
      results.push({ name: step.name, ok: false, skipped: true, exitCode: -1, durationMs: 0, logFile: '', tail: '因前置打包失败而跳过' })
      continue
    }
    const r = runOne(step, logDir, canonicalRoot)
    results.push(r)
    if (!r.ok && step.name === 'electron-vite 生产构建') buildFailed = true
  }

  const ok = results.every((r) => r.ok)
  const durationMs = Date.now() - start
  if (asJson) {
    process.stdout.write(JSON.stringify({ ok, durationMs, results }, null, 2) + '\n')
  } else {
    process.stdout.write('===== AI 自检报告 =====\n' + formatCheckSummary(results).summary + '\n')
    for (const r of results) {
      if (!r.ok && r.tail) process.stdout.write(`\n--- [${r.name}] 关键错误（完整日志见 ${r.logFile}）---\n${r.tail}\n`)
    }
    process.stdout.write(`\n总体结果: ${ok ? '全部通过 ✓' : '存在失败 ✗'}（耗时 ${(durationMs / 1000).toFixed(1)}s）\n`)
  }
  process.exit(ok ? 0 : 1)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main()
