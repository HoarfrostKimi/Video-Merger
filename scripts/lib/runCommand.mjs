// scripts/lib/runCommand.mjs - Windows/macOS/Linux 通用的子进程执行助手（避免 Windows 直接 spawn npm 报 ENOENT）
import { spawnSync } from 'node:child_process'

export function runCommand(command, args = [], opts = {}) {
  const isWin = process.platform === 'win32'
  let cmd = command
  let finalArgs = args
  if (isWin && command === 'npm') {
    cmd = process.env.ComSpec || 'cmd.exe'
    finalArgs = ['/d', '/s', '/c', ['npm', ...args].join(' ')]
  }
  const env = { ...process.env, ...(opts.env || {}) }
  if (opts.cleanCi) {
    delete env.CI
    env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
  }
  const r = spawnSync(cmd, finalArgs, {
    cwd: opts.cwd,
    stdio: opts.silent ? 'pipe' : 'inherit',
    encoding: opts.silent ? 'utf-8' : undefined,
    env,
    maxBuffer: 50 * 1024 * 1024,
  })
  if (r.error) throw r.error
  if (r.status !== 0) {
    const err = new Error(`${command} ${args.join(' ')} 失败（退出码 ${r.status}）`)
    err.status = r.status || 1
    throw err
  }
  return r.stdout || ''
}

export function tryRun(command, args = [], cwd) {
  const r = spawnSync(command, args, { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 })
  return { ok: r.status === 0, stdout: (r.stdout || '').trim() }
}
