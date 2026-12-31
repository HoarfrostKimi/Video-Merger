// recordingService.ts - 托管内置录播控制台子进程与无头录制引擎（都只监听回环随机端口）
// 录制引擎（recorder-engine）是独立常驻 Node 进程：关闭视频合并 App 只停控制台与临时推流，录制在后台继续。
import { fork, spawn, type ChildProcess } from 'child_process'
import { randomBytes } from 'crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import type { AppConfig } from './config'
import { getInputFolders } from '../shared/inputFolders'
import { appendAppLog } from './appLogger'

export type RecordingConsoleState = 'starting' | 'ready' | 'error'

export interface RecordingConsoleStatus {
  state: RecordingConsoleState
  url: string
  port: number
  engineOnline: boolean
  message: string
}

export interface RecordingRuntimePaths {
  appPath: string
  resourcesPath: string
  packaged: boolean
  userDataDir: string
  /** App config.json 路径（录制引擎只读其中的 recorder 块并热加载） */
  appConfigPath?: string
  /** 内置 FFmpeg 可执行文件（录制引擎与预览转封装共用） */
  ffmpegPath?: string
  ffprobePath?: string
  /** 专用录制引擎（BililiveRecorder.Cli.exe，recorderType=bililive） */
  bililivePath?: string
  /** mesio 下载器（recorderType=mesio） */
  mesioPath?: string
  /** 录播 Cookie 密钥文件（userData/recorder/secrets.json，引擎通过 --secrets 读取） */
  secretsPath?: string
  /** 测试/调试可覆盖引擎健康检查间隔（默认 15s） */
  supervisorIntervalMs?: number
}

export interface RecordingRuntimeConfig {
  port: number
  host: string
  auth: { token: string }
  /** 内置录制引擎接口（recorder-engine）与访问 token，由主进程每次启动时重建 */
  engine: { base: string; timeoutMs?: number; token?: string }
  ffmpegPath?: string
  ffprobePath?: string
  recordRoots: string[]
  mergedDir: string
  merger: { base: string; configPaths?: string[] }
  mergerProxy: { enabled: boolean; port?: number }
  cacheDir: string
  scanIntervalMs?: number
  historyIntervalMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 开发态取项目目录，安装版取 asarUnpack 后的真实磁盘目录（子进程无法从 app.asar 内 fork）。 */
export function resolveRecordingConsoleRoot(paths: Pick<RecordingRuntimePaths, 'appPath' | 'resourcesPath' | 'packaged'>): string {
  if (paths.packaged) {
    return join(paths.resourcesPath, 'app.asar.unpacked', 'recording-console')
  }
  return join(paths.appPath, 'recording-console')
}

/** 运行时文件全部放 userData；安装目录保持只读，缓存/房间头像缓存不写进去。 */
export function getRecordingConsoleDataDir(userDataDir: string): string {
  return join(userDataDir, 'recording-console')
}

/** 录制引擎数据目录：rooms.json / state.json / history.jsonl / daemon.json / logs */
export function getRecorderDataDir(userDataDir: string): string {
  return join(userDataDir, 'recorder')
}

/**
 * BililiveRecorder.Cli 不认 --disable-log-file，会把日志写到自身所在目录的 logs/ 下。
 * 为不污染安装资源目录，首次使用时把它复制到 userData/recorder/bin/<大小-mtime>/ 再启动（同版本只复制一次）。
 * 复制失败时退回原路径，保证录制仍可用。
 */
export function prepareBililiveBinary(paths: RecordingRuntimePaths): string | undefined {
  const src = paths.bililivePath
  if (!src || !existsSync(src)) return src
  try {
    const st = statSync(src)
    const tag = `${st.size}-${Math.round(st.mtimeMs)}`
    const baseDir = join(getRecorderDataDir(paths.userDataDir), 'bin')
    const dir = join(baseDir, tag)
    const dest = join(dir, 'BililiveRecorder.Cli.exe')
    if (!existsSync(dest)) {
      mkdirSync(dir, { recursive: true })
      const tmp = `${dest}.tmp-${process.pid}`
      copyFileSync(src, tmp)
      renameSync(tmp, dest)
    }
    // 清理旧版本副本（只保留当前版本；失败不影响启动）
    try {
      for (const name of readdirSync(baseDir)) {
        if (name === tag) continue
        rmSync(join(baseDir, name), { recursive: true, force: true, maxRetries: 1 })
      }
    } catch { /* ignore */ }
    return dest
  } catch (e) {
    appendAppLog('warn', 'recorder-engine', `准备 BililiveRecorder 工作副本失败，将直接使用资源目录版本：${(e as Error).message}`)
    return src
  }
}

/** 开发态取项目目录，安装版取 asarUnpack 后的真实磁盘文件（子进程无法从 app.asar 内运行）。 */
export function resolveRecorderEngineEntry(paths: Pick<RecordingRuntimePaths, 'appPath' | 'resourcesPath' | 'packaged'>): string {
  if (paths.packaged) {
    return join(paths.resourcesPath, 'app.asar.unpacked', 'recorder-engine', 'build', 'recorder-engine.cjs')
  }
  return join(paths.appPath, 'recorder-engine', 'build', 'recorder-engine.cjs')
}

interface RecorderDaemonInfo {
  port: number
  token: string
  pid?: number
  entryMtimeMs?: number
}

function readRecorderDaemon(dataDir: string): RecorderDaemonInfo | null {
  try {
    const p = join(dataDir, 'daemon.json')
    if (!existsSync(p)) return null
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>
    const port = Number(raw.port)
    if (!Number.isInteger(port) || port <= 0 || port >= 65536) return null
    return {
      port,
      token: typeof raw.token === 'string' ? raw.token : '',
      pid: typeof raw.pid === 'number' ? raw.pid : undefined,
      entryMtimeMs: typeof raw.entryMtimeMs === 'number' ? raw.entryMtimeMs : undefined
    }
  } catch {
    return null
  }
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function shutdownRecorderDaemon(info: RecorderDaemonInfo): Promise<void> {
  const base = `http://127.0.0.1:${info.port}`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 2500)
  try {
    await fetch(`${base}/shutdown`, { method: 'POST', headers: { Authorization: info.token }, signal: ctrl.signal })
  } catch {
    /* 引擎可能已退出 */
  } finally {
    clearTimeout(timer)
  }
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    if (!(await probeRecorderEngine(base, 400))) return
    await sleepMs(150)
  }
}

let engineStarting: Promise<{ base: string; token: string }> | null = null

/** 查询引擎 /metrics（用于升级前判断是否有活跃录制，避免强制切段） */
async function fetchEngineMetrics(info: RecorderDaemonInfo): Promise<{ recording?: number } | null> {
  if (!info.token) return null
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 1500)
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/metrics`, {
      headers: { Authorization: info.token },
      signal: ctrl.signal,
    })
    if (!res.ok) return null
    const data = (await res.json()) as { recording?: number }
    return data && typeof data === 'object' ? data : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 确保无头录制引擎在后台运行：优先复用已存活的 daemon；引擎包更新/离线时拉起新进程。
 * 录制引擎独立于 App 生命周期（detached），关闭 App 不会结束它，已开始的录制继续。
 */
export async function ensureRecorderEngine(paths: RecordingRuntimePaths): Promise<{ base: string; token: string }> {
  if (engineStarting) return engineStarting
  engineStarting = (async () => {
    const entry = resolveRecorderEngineEntry(paths)
    if (!existsSync(entry)) throw new Error(`找不到录制引擎入口：${entry}`)
    const dataDir = getRecorderDataDir(paths.userDataDir)
    mkdirSync(dataDir, { recursive: true })
    const localMtime = Math.round(statSync(entry).mtimeMs)

    const existing = readRecorderDaemon(dataDir)
    if (existing) {
      const base = `http://127.0.0.1:${existing.port}`
      const online = await probeRecorderEngine(base, 800)
      if (online && existing.entryMtimeMs === localMtime) {
        return { base, token: existing.token }
      }
      if (online) {
        // 有录制进行中时不强切：保留旧引擎继续录制，避免把一个场次切成两段；下次空闲启动时再切换
        const metrics = await fetchEngineMetrics(existing)
        if (metrics && Number(metrics.recording) > 0) {
          appendAppLog('info', 'recorder-engine', `检测到录制引擎更新，但当前有 ${metrics.recording} 路录制进行中，暂缓切换（下次空闲启动生效）`)
          return { base, token: existing.token }
        }
        // 引擎包已更新且空闲：优雅停掉旧进程，再启动新版本
        appendAppLog('info', 'recorder-engine', '检测到录制引擎更新，正在重启后台引擎')
        await shutdownRecorderDaemon(existing)
      }
    }

    const token = randomBytes(16).toString('hex')
    const args = [entry, '--data-dir', dataDir, '--ffmpeg', paths.ffmpegPath || 'ffmpeg', '--port', '0', '--token', token]
    if (paths.appConfigPath) args.push('--app-config', paths.appConfigPath)
    if (paths.secretsPath) args.push('--secrets', paths.secretsPath)
    if (paths.ffprobePath) args.push('--ffprobe', paths.ffprobePath)
    const bililiveBin = prepareBililiveBinary(paths)
    if (bililiveBin) args.push('--bililive', bililiveBin)
    if (paths.mesioPath) args.push('--mesio', paths.mesioPath)
    let proc: ChildProcess
    try {
      proc = spawn(process.execPath, args, {
        cwd: dirname(entry),
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch (e) {
      throw new Error(`启动录制引擎失败：${(e as Error).message}`)
    }
    proc.on('error', (err) => {
      console.error('[recorder-engine] 启动失败:', err.message)
    })
    proc.unref()

    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const daemon = readRecorderDaemon(dataDir)
      if (daemon && daemon.token === token) {
        const base = `http://127.0.0.1:${daemon.port}`
        if (await probeRecorderEngine(base, 500)) {
          appendAppLog('info', 'recorder-engine', `录制引擎已就绪：${base}`)
          return { base, token }
        }
      }
      await sleepMs(150)
    }
    throw new Error('录制引擎启动超时（请检查 userData/recorder/logs 下的引擎日志）')
  })().finally(() => { engineStarting = null })
  return engineStarting
}

/**
 * 合并已有录播配置与合并 App 当前目录配置。
 * 目录只认合并 App 的输入/输出目录，避免两边各配一遍；端口固定为回环随机端口，不抢独立 8080。
 */
export function buildRecordingRuntimeConfig(
  existing: unknown,
  appConfig: AppConfig,
  userDataDir: string,
  engine?: { base: string; token: string } | null,
  extra?: { ffmpegPath?: string; ffprobePath?: string }
): RecordingRuntimeConfig {
  const prevRaw = isRecord(existing) ? existing : {}
  // 旧版运行时配置里的 blt 块（已重命名为 engine）不再保留，避免旧字段/旧 token 残留
  const { blt: _legacyBlt, ...prev } = prevRaw
  const prevEngine = isRecord(prev.engine) ? prev.engine : {}
  const prevMerger = isRecord(prev.merger) ? prev.merger : {}
  const appFolders = getInputFolders(appConfig)
  const prevRoots = Array.isArray(prev.recordRoots) ? prev.recordRoots.filter((p): p is string => typeof p === 'string' && p.trim() !== '') : []
  const recordRoots = appFolders.length > 0 ? appFolders : prevRoots
  const mergedDir = typeof appConfig.outputFolder === 'string' && appConfig.outputFolder.trim()
    ? appConfig.outputFolder.trim()
    : (typeof prev.mergedDir === 'string' ? prev.mergedDir : '')
  const dataDir = getRecordingConsoleDataDir(userDataDir)

  return {
    ...prev,
    port: 0,
    host: '127.0.0.1',
    auth: { token: '' },
    engine: {
      ...prevEngine,
      base: engine?.base || (typeof prevEngine.base === 'string' ? prevEngine.base : ''),
      token: engine?.token ?? (typeof prevEngine.token === 'string' ? prevEngine.token : ''),
      timeoutMs: typeof prevEngine.timeoutMs === 'number' ? prevEngine.timeoutMs : 20000,
    },
    ffmpegPath: extra?.ffmpegPath || (typeof prev.ffmpegPath === 'string' ? prev.ffmpegPath : undefined),
    ffprobePath: extra?.ffprobePath || (typeof prev.ffprobePath === 'string' ? prev.ffprobePath : undefined),
    recordRoots,
    mergedDir,
    // 合并页已由视频合并 App 原生提供：内嵌模式不再启动 8081 反代，也不去探测手机面板。
    merger: { ...prevMerger, base: 'http://127.0.0.1:9' },
    mergerProxy: { enabled: false },
    cacheDir: join(dataDir, 'cache'),
  }
}

export function parseReadyLine(line: string): number | null {
  const marker = '__RECORDING_CONSOLE_READY__ '
  const at = line.indexOf(marker)
  if (at < 0) return null
  try {
    const parsed = JSON.parse(line.slice(at + marker.length).trim())
    const port = Number(parsed?.port)
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
  } catch {
    return null
  }
}

export function isTrustedRecordingUrl(raw: string, port: number): boolean {
  if (!Number.isInteger(port) || port <= 0) return false
  try {
    const u = new URL(raw)
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && Number(u.port) === port
  } catch {
    return false
  }
}

function writeRuntimeConfig(configPath: string, data: RecordingRuntimeConfig): void {
  mkdirSync(dirname(configPath), { recursive: true })
  mkdirSync(data.cacheDir, { recursive: true })
  const tmp = `${configPath}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8')
  // 与主配置一样原子替换，避免子进程读到半截 JSON。
  renameSync(tmp, configPath)
}

let child: ChildProcess | null = null
let status: RecordingConsoleStatus = {
  state: 'starting',
  url: '',
  port: 0,
  engineOnline: false,
  message: '录播监控正在启动',
}
let starting: Promise<RecordingConsoleStatus> | null = null
let stopping = false
let logTail: string[] = []
let currentConfig: RecordingRuntimeConfig | null = null

function setError(message: string): void {
  status = { state: 'error', url: '', port: 0, engineOnline: false, message }
}

export async function probeRecorderEngine(base: string, timeoutMs = 1200): Promise<boolean> {
  if (!base) return false
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await fetch(base, { signal: ctrl.signal })
      await res.arrayBuffer().catch(() => {})
      return res.status < 500
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return false
  }
}

function statusSnapshot(engineOnline: boolean): RecordingConsoleStatus {
  return { ...status, engineOnline }
}

async function startInternal(paths: RecordingRuntimePaths, appConfig: AppConfig): Promise<RecordingConsoleStatus> {
  if (child && child.exitCode === null && status.state === 'ready') {
    return Promise.resolve(status)
  }
  stopping = false
  status = { state: 'starting', url: '', port: 0, engineOnline: false, message: '录播监控正在启动' }
  logTail = []

  const root = resolveRecordingConsoleRoot(paths)
  const entry = join(root, 'server.js')
  if (!existsSync(entry)) {
    setError(`找不到录播控制台入口：${entry}`)
    return Promise.resolve(status)
  }

  // 生产/开发主进程会传入 ffmpegPath：此时确保无头录制引擎在后台运行；单测不传则维持旧行为
  let engine: { base: string; token: string } | null = null
  if (paths.ffmpegPath) {
    try {
      engine = await ensureRecorderEngine(paths)
    } catch (e) {
      const message = `录制引擎启动失败：${(e as Error).message}`
      console.error('[App] ' + message)
      appendAppLog('error', 'recorder-engine', message)
    }
  }

  const dataDir = getRecordingConsoleDataDir(paths.userDataDir)
  const configPath = join(dataDir, 'config.json')
  let existing: unknown = null
  try {
    if (existsSync(configPath)) existing = JSON.parse(readFileSync(configPath, 'utf-8'))
  } catch {
    existing = null // 损坏的旧运行配置不阻塞启动，下面按当前 App 配置重建
  }
  const runtimeConfig = buildRecordingRuntimeConfig(existing, appConfig, paths.userDataDir, engine, {
    ffmpegPath: paths.ffmpegPath,
    ffprobePath: paths.ffprobePath,
  })
  currentConfig = runtimeConfig
  try {
    writeRuntimeConfig(configPath, runtimeConfig)
  } catch (e) {
    setError(`写入录播配置失败：${(e as Error).message}`)
    return Promise.resolve(status)
  }

  return new Promise((resolve) => {
    let settled = false
    const finish = (st: RecordingConsoleStatus): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(st)
    }

    let proc: ChildProcess
    try {
      proc = fork(entry, [], {
        cwd: root,
        execPath: process.execPath,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          RECORDING_CONSOLE_CONFIG: configPath,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      })
    } catch (e) {
      setError(`启动录播监控失败：${(e as Error).message}`)
      finish(status)
      return
    }
    child = proc

    const pushLog = (line: string): void => {
      const text = line.trim()
      if (!text) return
      logTail.push(text)
      if (logTail.length > 12) logTail.shift()
      // 子进程输出同步进主进程运行日志（已安装 appLogger 时生效，未安装为空操作）
      appendAppLog('info', 'recording-console', text)
    }
    const onReady = (line: string): void => {
      const port = parseReadyLine(line)
      if (!port || settled) return
      const url = `http://127.0.0.1:${port}`
      if (!isTrustedRecordingUrl(url, port)) {
        setError('录播监控返回了不可信地址')
        finish(status)
        return
      }
      status = { state: 'ready', url, port, engineOnline: false, message: '' }
      finish(status)
    }
    let stdoutBuf = ''
    let stderrBuf = ''
    const consume = (chunk: Buffer | string, isErr: boolean): void => {
      // 分块回调不保证按行切开，必须自己缓存半行，否则 READY 标记可能被截断。
      const next = (isErr ? stderrBuf : stdoutBuf) + String(chunk)
      const lines = next.split(/\r?\n/)
      const rest = lines.pop() || ''
      if (isErr) stderrBuf = rest
      else stdoutBuf = rest
      for (const line of lines) {
        pushLog(line)
        if (!isErr) onReady(line)
      }
    }
    proc.stdout?.on('data', (chunk) => consume(chunk, false))
    proc.stderr?.on('data', (chunk) => consume(chunk, true))

    const timeout = setTimeout(() => {
      if (settled) return
      const detail = logTail.slice(-3).join(' | ')
      setError(`录播监控启动超时${detail ? `：${detail}` : ''}`)
      try { proc.kill() } catch { /* ignore */ }
      finish(status)
    }, 15000)

    proc.once('error', (err) => {
      if (child === proc) child = null
      if (!settled) {
        setError(`录播监控启动失败：${err.message}`)
        finish(status)
      }
    })
    proc.once('exit', (code) => {
      if (child === proc) child = null
      if (stopping) return
      const detail = logTail.slice(-3).join(' | ')
      const message = `录播监控已退出（${code ?? '未知'}）${detail ? `：${detail}` : ''}`
      if (!settled) {
        setError(message)
        finish(status)
      } else if (status.state === 'ready') {
        setError(message)
      }
    })
  })
}

let supervisorTimer: NodeJS.Timeout | null = null
let supervisorPaths: RecordingRuntimePaths | null = null
let supervisorAppConfig: AppConfig | null = null
let supervisorBusy = false
let supervisorFails = 0
let supervisorRestarts = 0
let supervisorNextRestartAt = 0

const supervisorDebug = (msg: string): void => {
  if (process.env.VM_RECORDER_SUPERVISOR_DEBUG === '1') console.error('[supervisor] ' + msg)
}

/** 主进程运行期间的引擎健康监督：控制台就绪后定时探活，连续失败自动重启控制台/引擎（指数退避）。 */
export async function runEngineHealthCheck(): Promise<void> {
  if (supervisorBusy || !supervisorPaths || !supervisorAppConfig) return
  if (stopping || !child || child.exitCode !== null || status.state !== 'ready') {
    supervisorDebug(`skip state=${status.state} child=${child ? child.exitCode : 'null'} stopping=${stopping}`)
    return
  }
  const base = currentConfig?.engine.base
  if (!base) return
  const healthy = await probeRecorderEngine(base, 1000)
  supervisorDebug(`probe ${base} -> ${healthy} fails=${supervisorFails}`)
  if (healthy) {
    supervisorFails = 0
    supervisorRestarts = 0
    supervisorNextRestartAt = 0
    return
  }
  supervisorFails += 1
  if (supervisorFails < 2 || Date.now() < supervisorNextRestartAt) return
  supervisorDebug('restart triggered')
  supervisorBusy = true
  supervisorFails = 0
  supervisorRestarts += 1
  const delay = Math.min(60000, 5000 * 2 ** Math.min(3, supervisorRestarts - 1))
  supervisorNextRestartAt = Date.now() + delay
  appendAppLog('warn', 'recorder-engine', `录制引擎连续探活失败，正在自动重启（第 ${supervisorRestarts} 次）`)
  try {
    await restartRecordingConsole(supervisorPaths, supervisorAppConfig)
    emitRecordingUpdate('status')
  } catch (e) {
    appendAppLog('error', 'recorder-engine', `自动重启录制服务失败：${(e as Error).message}`)
  } finally {
    supervisorBusy = false
  }
}

export function stopEngineSupervisor(): void {
  if (supervisorTimer) {
    clearInterval(supervisorTimer)
    supervisorTimer = null
  }
  supervisorFails = 0
}

function ensureEngineSupervisor(paths: RecordingRuntimePaths, appConfig: AppConfig): void {
  supervisorPaths = paths
  supervisorAppConfig = appConfig
  if (!paths.ffmpegPath || supervisorTimer) return
  const interval = Math.max(250, paths.supervisorIntervalMs || 15000)
  supervisorTimer = setInterval(() => { void runEngineHealthCheck() }, interval)
  if (typeof supervisorTimer.unref === 'function') supervisorTimer.unref()
}

export async function startRecordingConsole(paths: RecordingRuntimePaths, appConfig: AppConfig): Promise<RecordingConsoleStatus> {
  invalidateRecordingApiCache()
  ensureEngineSupervisor(paths, appConfig)
  startOverviewWatch()
  if (starting) return starting
  starting = startInternal(paths, appConfig).finally(() => { starting = null })
  return starting
}

export async function restartRecordingConsole(paths: RecordingRuntimePaths, appConfig: AppConfig): Promise<RecordingConsoleStatus> {
  if (starting) await starting.catch(() => undefined)
  await stopRecordingConsole()
  return startRecordingConsole(paths, appConfig)
}

export function stopRecordingConsole(): Promise<void> {
  invalidateRecordingApiCache()
  stopEngineSupervisor()
  stopOverviewWatch()
  const proc = child
  if (!proc || proc.exitCode !== null) {
    child = null
    return Promise.resolve()
  }
  stopping = true
  return new Promise((resolve) => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      try { proc.kill() } catch { /* ignore */ }
      finish()
    }, 2500)
    proc.once('exit', finish)
    try {
      if (proc.connected) proc.send('shutdown')
      else proc.kill()
    } catch {
      try { proc.kill() } catch { /* ignore */ }
    }
  })
}

/** 查询状态时顺带探测内置录制引擎：引擎掉线不影响控制台加载，但要给用户明确提示。 */
export async function getRecordingConsoleStatus(): Promise<RecordingConsoleStatus> {
  const engineBase = currentConfig?.engine.base || ''
  const engineOnline = engineBase ? await probeRecorderEngine(engineBase) : false
  return statusSnapshot(engineOnline)
}

/**
 * 录播控制台回环源地址（如 http://127.0.0.1:54321）；未就绪返回 null。
 * 只读取当前状态，不探测引擎，供手机端媒体/封面的流式代理直连使用。
 */
export function getRecordingConsoleOrigin(): string | null {
  if (status.state === 'ready' && status.url && status.port > 0) return status.url
  return null
}

export type RecordingApiMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

export interface RecordingApiRequest {
  method?: RecordingApiMethod
  path: string
  body?: unknown
}

export interface RecordingApiResult {
  ok: boolean
  status: number
  data?: unknown
  error?: string
}

const RECORDING_API_METHODS = new Set<RecordingApiMethod>(['GET', 'POST', 'PUT', 'DELETE'])
const MAX_RECORDING_API_BODY = 64 * 1024

/** 主进程短缓存：主窗口与监控室同时轮询时合并请求，避免重复打录播服务 */
const RECORDING_API_CACHE_TTL_MS = 1200
/** 只缓存只读接口；写接口成功后整体失效 */
const RECORDING_API_CACHEABLE_PATHS = new Set<string>([
  '/api/rooms',
  '/api/overview',
  '/api/videos',
  '/api/videos/owners',
  '/api/config',
  '/api/hls',
])

interface RecordingApiCacheEntry {
  status: number
  data: unknown
  expiresAt: number
}

const recordingApiCache = new Map<string, RecordingApiCacheEntry>()
const recordingApiInflight = new Map<string, Promise<RecordingApiResult>>()
const recordingApiCacheStats = { hits: 0, misses: 0, deduped: 0 }
// 每次失效自增：失效前发出的请求即使晚到，也不能把旧数据写回缓存
let recordingApiGeneration = 0

export interface RecordingApiCacheStats {
  hits: number
  misses: number
  deduped: number
  size: number
}

/** 清空短缓存与进行中记录（写操作成功、启停控制台、配置热加载后调用） */
export function invalidateRecordingApiCache(): void {
  recordingApiGeneration += 1
  recordingApiCache.clear()
  recordingApiInflight.clear()
}

/** 供单测断言缓存命中 / 并发合并；不影响运行时行为 */
export function getRecordingApiCacheStats(): RecordingApiCacheStats {
  return {
    hits: recordingApiCacheStats.hits,
    misses: recordingApiCacheStats.misses,
    deduped: recordingApiCacheStats.deduped,
    size: recordingApiCache.size,
  }
}

function cloneCachedData(data: unknown): unknown {
  if (Array.isArray(data)) return [...data]
  if (isRecord(data)) return { ...data }
  return data
}

/** 只放行录播服务自身 /api/ 下的只读或受控写入接口，杜绝渲染层借代理访问任意地址。 */
export function buildRecordingApiUrl(base: string, rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.length > 512) return null
  if (!rawPath.startsWith('/api/') || rawPath.startsWith('//')) return null
  // eslint-disable-next-line no-control-regex -- 拒绝 URL 路径里的反斜杠与控制字符
  if (/[\\\u0000-\u001f]/.test(rawPath) || rawPath.includes('..')) return null
  try {
    const target = new URL(rawPath, base.endsWith('/') ? base : `${base}/`)
    return target.pathname.startsWith('/api/') ? target.toString() : null
  } catch {
    return null
  }
}

async function fetchRecordingApi(url: string, method: RecordingApiMethod, body: string | undefined): Promise<RecordingApiResult> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 90000)
  try {
    const res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body,
      signal: ctrl.signal,
    })
    const text = await res.text()
    let data: unknown = undefined
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = { error: text.slice(0, 300) }
      }
    }
    if (!res.ok) {
      const message = isRecord(data) && typeof data.error === 'string'
        ? data.error
        : `录播服务返回 ${res.status}`
      return { ok: false, status: res.status, data, error: message }
    }
    return { ok: true, status: res.status, data }
  } catch (e) {
    const aborted = (e as Error)?.name === 'AbortError'
    return { ok: false, status: aborted ? 504 : 502, error: aborted ? '录播服务响应超时' : '无法连接录播服务' }
  } finally {
    clearTimeout(timer)
  }
}

// ---- 录播状态变更推送：主进程监听控制台概览变化/写操作成功后通知渲染层，前端无需高频轮询 ----
export interface RecordingUpdateEvent {
  type: 'data' | 'overview' | 'status'
  at: number
}

type RecordingUpdateListener = (event: RecordingUpdateEvent) => void
const recordingUpdateListeners = new Set<RecordingUpdateListener>()
let overviewWatchTimer: NodeJS.Timeout | null = null
let lastOverviewSignature = ''

export function subscribeRecordingUpdates(listener: RecordingUpdateListener): () => void {
  recordingUpdateListeners.add(listener)
  return () => {
    recordingUpdateListeners.delete(listener)
  }
}

function emitRecordingUpdate(type: RecordingUpdateEvent['type']): void {
  if (recordingUpdateListeners.size === 0) return
  const event: RecordingUpdateEvent = { type, at: Date.now() }
  for (const fn of recordingUpdateListeners) {
    try {
      fn(event)
    } catch {
      /* 单个订阅者异常不影响其它窗口 */
    }
  }
}

async function pollOverviewChange(): Promise<void> {
  if (status.state !== 'ready' || !status.url || status.port <= 0 || recordingUpdateListeners.size === 0) return
  const url = buildRecordingApiUrl(status.url, '/api/overview')
  if (!url || !isTrustedRecordingUrl(url, status.port)) return
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 2500)
  try {
    const res = await fetch(url, { signal: ctrl.signal })
    if (!res.ok) return
    const data = (await res.json()) as { rooms?: unknown; engineError?: unknown } | null
    const signature = JSON.stringify({ rooms: data?.rooms ?? null, error: data?.engineError ?? null })
    if (lastOverviewSignature && signature !== lastOverviewSignature) emitRecordingUpdate('overview')
    lastOverviewSignature = signature
  } catch {
    /* 控制台短暂不可达由监督器处理 */
  } finally {
    clearTimeout(timer)
  }
}

function startOverviewWatch(): void {
  if (overviewWatchTimer) return
  lastOverviewSignature = ''
  overviewWatchTimer = setInterval(() => { void pollOverviewChange() }, 3000)
  if (typeof overviewWatchTimer.unref === 'function') overviewWatchTimer.unref()
}

function stopOverviewWatch(): void {
  if (overviewWatchTimer) {
    clearInterval(overviewWatchTimer)
    overviewWatchTimer = null
  }
  lastOverviewSignature = ''
}

/** 主进程替渲染层转发到回环录播服务；媒体流不走这里，直接由 <video>/hls.js 拉回环地址。 */
export async function requestRecordingApi(req: RecordingApiRequest): Promise<RecordingApiResult> {
  if (status.state !== 'ready' || !status.url || status.port <= 0) {
    return { ok: false, status: 503, error: status.message || '录播监控尚未就绪' }
  }
  const method = (req?.method || 'GET').toUpperCase() as RecordingApiMethod
  if (!RECORDING_API_METHODS.has(method)) {
    return { ok: false, status: 400, error: '不支持的请求方式' }
  }
  const url = buildRecordingApiUrl(status.url, req?.path)
  if (!url || !isTrustedRecordingUrl(url, status.port)) {
    return { ok: false, status: 400, error: '不合法的录播接口地址' }
  }
  let body: string | undefined
  if (method !== 'GET' && req.body !== undefined) {
    try {
      body = JSON.stringify(req.body ?? {})
    } catch {
      return { ok: false, status: 400, error: '请求内容无法序列化' }
    }
    if (Buffer.byteLength(body, 'utf-8') > MAX_RECORDING_API_BODY) {
      return { ok: false, status: 413, error: '请求内容过大' }
    }
  }

  const isGet = method === 'GET'
  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    return { ok: false, status: 400, error: '不合法的录播接口地址' }
  }
  const pathname = parsedUrl.pathname
  const forceRefresh = parsedUrl.searchParams.get('force') === '1'
  // 只读接口短缓存；force=1（手动强制刷新房间）跳过缓存直连，成功后清空缓存。
  const cacheable = isGet && !forceRefresh && RECORDING_API_CACHEABLE_PATHS.has(pathname)

  if (cacheable) {
    const cached = recordingApiCache.get(url)
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        recordingApiCacheStats.hits += 1
        return { ok: true, status: cached.status, data: cloneCachedData(cached.data) }
      }
      recordingApiCache.delete(url)
    }
    const pending = recordingApiInflight.get(url)
    if (pending) {
      recordingApiCacheStats.deduped += 1
      return pending
    }
  }

  if (!cacheable) {
    // 写操作不计入缓存未命中统计；force=1 等直连 GET 计入
    if (isGet) recordingApiCacheStats.misses += 1
    const result = await fetchRecordingApi(url, method, body)
    // 写操作成功或强制刷新成功后整体失效，避免旧缓存覆盖新状态
    if (result.ok && (!isGet || forceRefresh)) {
      invalidateRecordingApiCache()
      emitRecordingUpdate('data')
    }
    return result
  }

  recordingApiCacheStats.misses += 1
  const generation = recordingApiGeneration
  const tracked = fetchRecordingApi(url, method, body)
    .then((result) => {
      // 仅缓存就绪状态下的成功响应；失效后晚到的响应不写回
      if (generation === recordingApiGeneration && result.ok && status.state === 'ready') {
        recordingApiCache.set(url, {
          status: result.status,
          data: result.data,
          expiresAt: Date.now() + RECORDING_API_CACHE_TTL_MS,
        })
      }
      return result
    })
    .finally(() => {
      if (recordingApiInflight.get(url) === tracked) recordingApiInflight.delete(url)
    })
  recordingApiInflight.set(url, tracked)
  return tracked
}

/**
 * 配置保存后主动通知内置录制引擎热加载（POST {engineBase}/reload，Authorization 用引擎 token）。
 * 仅在内置引擎就绪且拿到 token 时调用；未拿到引擎 token（引擎未启动）或失败只记日志，不影响配置保存。
 */
export async function notifyRecorderConfigChanged(): Promise<boolean> {
  if (status.state !== 'ready') return false
  const base = currentConfig?.engine.base
  const token = currentConfig?.engine.token
  if (!base || !token) return false
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 2000)
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/reload`, {
      method: 'POST',
      headers: { Authorization: token },
      signal: ctrl.signal,
    })
    await res.arrayBuffer().catch(() => {})
    if (!res.ok) {
      appendAppLog('warn', 'recorder-engine', `通知录制引擎热加载配置失败：HTTP ${res.status}`)
      return false
    }
    // 配置已热加载：清掉主进程短缓存，下次轮询读取最新配置
    invalidateRecordingApiCache()
    return true
  } catch (e) {
    appendAppLog('warn', 'recorder-engine', `通知录制引擎热加载配置失败：${(e as Error).message}`)
    return false
  } finally {
    clearTimeout(timer)
  }
}
