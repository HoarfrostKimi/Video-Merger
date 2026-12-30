// scripts/release.mjs - 纯本地发布新版本：门禁 → 递增版本 → 本地提交 → 本地打 tag（默认绝不推送远端）
// 用法：
//   npm run release                 # patch 递增，只本地提交与打 tag，不上传 GitHub
//   npm run release -- minor        # minor 递增（仍只本地）
//   npm run release -- 1.2.3        # 指定版本号
//   npm run release -- --push       # 显式要求时才推送 origin master 与 tag（上传慢，默认关闭）
//   npm run release -- --dry-run    # 只打印计划，不改文件/不碰 git
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildReleasePlan } from './lib/releaseCore.mjs'
import { rolloverUnreleased } from './lib/changelogCore.mjs'
import { runCommand, tryRun } from './lib/runCommand.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function gitStdout(args) {
  const r = tryRun('git', args, ROOT)
  return r.ok ? r.stdout : ''
}

function main() {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const doPush = args.includes('--push') && !args.includes('--no-push')
  const bumpArg = args.find((a) => !a.startsWith('--')) || 'patch'

  const pkgPath = join(ROOT, 'package.json')
  const currentVersion = JSON.parse(readFileSync(pkgPath, 'utf-8')).version
  const branch = gitStdout(['rev-parse', '--abbrev-ref', 'HEAD'])
  const clean = gitStdout(['status', '--porcelain']) === ''

  const plan = buildReleasePlan({ currentVersion, bump: bumpArg, branch, clean })
  if (!plan.ok) throw new Error(plan.error)

  console.log(`===== Release 计划（${plan.currentVersion} → ${plan.nextVersion}，标签 ${plan.tag}，纯本地）=====`)
  for (const s of plan.steps) console.log(' - ' + s)
  if (doPush) console.log(' - 注意：显式传入了 --push，完成后将上传 master 与标签到 GitHub')
  if (dryRun) {
    console.log('[release] dry-run 结束，未修改文件或 git 状态。')
    return
  }

  // 提前在内存里算好更新日志归档（若 [Unreleased] 为空，在跑几分钟构建前先快速报错）
  const now = new Date()
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const changelogPath = join(ROOT, 'CHANGELOG.md')
  const nextChangelog = rolloverUnreleased(readFileSync(changelogPath, 'utf-8'), plan.tag, dateStr)
  if (dryRun) {
    console.log(`[release] CHANGELOG [Unreleased] 将归档为 "## [${plan.tag}] - ${dateStr}"（dry-run 不写盘）`)
  }

  // 1. 先发前门禁（确保提交的版本代码本身通过测试与类型检查）
  runCommand('npm', ['test'], { cwd: ROOT })
  runCommand('npm', ['run', 'typecheck'], { cwd: ROOT })
  runCommand('npm', ['run', 'dist'], { cwd: ROOT, cleanCi: true })
  runCommand('npm', ['run', 'verify:pack'], { cwd: ROOT })

  // 2. 更新版本号（package.json + package-lock.json）
  runCommand('npm', ['version', plan.nextVersion, '--no-git-tag-version'], { cwd: ROOT })

  // 3. 同步扩展 manifest.json 版本并校验 dist 与源码一致
  const manifestPath = join(ROOT, 'bilibili-extension', 'manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'))
  manifest.version = plan.nextVersion
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8')
  runCommand('node', ['scripts/check-extension-dist.mjs'], { cwd: ROOT })

  // 4. 落盘归档后的 CHANGELOG 并只提交版本相关文件（保留默认 git 钩子）
  writeFileSync(changelogPath, nextChangelog, 'utf-8')
  runCommand('git', ['add', 'package.json', 'package-lock.json', 'bilibili-extension/manifest.json', 'CHANGELOG.md'], { cwd: ROOT })
  runCommand('git', ['commit', '-m', `chore(release): ${plan.tag}`], { cwd: ROOT })
  runCommand('git', ['tag', '-a', plan.tag, '-m', `Release ${plan.tag}`], { cwd: ROOT })

  // 5. 推送（默认完全不上传，只有显式 --push 才执行）
  if (doPush) {
    runCommand('git', ['push', 'origin', 'master'], { cwd: ROOT })
    runCommand('git', ['push', 'origin', plan.tag], { cwd: ROOT })
  }

  console.log(`[release] 完成 ${plan.tag}！${doPush ? '（已按 --push 要求推送 GitHub master 与标签）' : '（纯本地完成：已提交 commit + 打本地 tag，未做任何网络上传）'}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (e) { console.error('[release] 失败:', e.message); process.exit(1) }
}
