#!/usr/bin/env node
// scripts/install-local.mjs - 本地一键构建 + 覆盖安装 + 重启 App（npm run update:local）
// 用法：
//   npm run update:local              # 校验门禁/扩展 dist → 打包 → 关旧 App → 静默安装(/S) → 重新启动
//   node scripts/install-local.mjs --dry-run   # 只打印执行计划，不打包、不关进程、不安装
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { runCommand } from './lib/runCommand.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function resolveInstallerPath(version, distDir = join(ROOT, 'dist')) {
  return join(distDir, `video-merger-${version}-setup.exe`)
}

export function resolveInstalledExe(localAppData = process.env.LOCALAPPDATA || '') {
  return join(localAppData, 'Programs', 'video-merger', 'video-merger.exe')
}

export function parseInstallArgs(argv) {
  return {
    dryRun: argv.includes('--dry-run'),
    skipBuild: argv.includes('--skip-build'),
  }
}

export function buildInstallPlan({ version, dryRun, skipBuild }) {
  const installerPath = resolveInstallerPath(version)
  const installedExe = resolveInstalledExe()
  return {
    installerPath,
    installedExe,
    dryRun,
    steps: [
      ...(dryRun || skipBuild ? [] : [
        'npm run check:extension（确认扩展 dist 是最新；不同步则先跑 npm run build:extension）',
        'npm run dist（环境去除 CI，CSC_IDENTITY_AUTO_DISCOVERY=false）',
      ]),
      `校验安装包存在: ${installerPath}`,
      dryRun ? '【dry-run 到此停止】不关闭运行中的 video-merger.exe，不执行安装' : '关闭正在运行的 video-merger.exe（避免旧进程占用导致覆盖失败）',
      ...(dryRun ? [] : [`运行静默安装: "${installerPath}" /S`]),
      ...(dryRun ? [] : [`启动新版本: "${installedExe}"`]),
    ],
  }
}

function isAppRunning() {
  if (process.platform !== 'win32') return false
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq video-merger.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf-8' })
  return /video-merger\.exe/i.test(r.stdout || '')
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function closeRunningApp() {
  if (!isAppRunning()) return
  console.log('[update:local] 正在关闭运行中的旧版 video-merger.exe ...')
  spawnSync('taskkill', ['/IM', 'video-merger.exe', '/F'], { stdio: 'ignore' })
  // 等进程退出与文件句柄释放（同步忙等最多 10s）
  const deadline = Date.now() + 10000
  while (Date.now() < deadline && isAppRunning()) {
    sleepSync(300)
  }
}

function launchInstalledApp(installedExe) {
  if (!existsSync(installedExe)) {
    console.warn(`[update:local] 未在默认路径找到已安装程序（${installedExe}），请从开始菜单手动启动。`)
    return
  }
  // 用 shell start 启动，让新进程脱离当前脚本生命周期
  const r = spawnSync('cmd.exe', ['/d', '/c', 'start', '', installedExe], { stdio: 'ignore' })
  console.log(r.status === 0 ? '[update:local] 已启动新版本 ✓' : '[update:local] 自动启动失败，请手动打开桌面图标')
}

function main() {
  const opts = parseInstallArgs(process.argv.slice(2))
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'))
  const plan = buildInstallPlan({ version: pkg.version, ...opts })
  console.log('===== 本地一键更新计划 =====')
  for (const s of plan.steps) console.log(' - ' + s)

  if (plan.dryRun) {
    console.log('[update:local] dry-run 完成，未执行任何安装/关进程操作。')
    return
  }

  if (!opts.skipBuild) {
    runCommand('node', ['scripts/check-extension-dist.mjs'], { cwd: ROOT })
    runCommand('npm', ['run', 'dist'], { cwd: ROOT, cleanCi: true })
  }
  if (!existsSync(plan.installerPath)) {
    throw new Error(`找不到安装包: ${plan.installerPath}（请先不带 --skip-build 运行，或先执行 npm run dist）`)
  }

  closeRunningApp()

  if (process.platform === 'win32') {
    console.log(`[update:local] 开始静默安装: ${plan.installerPath} /S`)
    const r = spawnSync(plan.installerPath, ['/S'], { cwd: ROOT, stdio: 'inherit', timeout: 180000 })
    if (r.status !== 0) throw new Error(`静默安装失败，退出码 ${r.status}（也可以手动双击运行 ${plan.installerPath}）`)
  } else {
    throw new Error('本地覆盖安装脚本目前只支持 Windows 安装版')
  }

  // NSIS 异步收尾给 3 秒缓冲
  sleepSync(3000)
  launchInstalledApp(plan.installedExe)
  console.log('[update:local] 完成！请到设置页底部核对 commit 与构建时间是否为新版本。')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (e) { console.error('[update:local] 失败:', e.message); process.exit(1) }
}
