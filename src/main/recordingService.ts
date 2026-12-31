// recordingService.ts - 托管内置录播控制台子进程（独立 Node 进程，只监听回环随机端口）
// 录播引擎 biliLive-tools 不归本服务管理：关闭视频合并 App 只停控制台与临时推流，录制继续。
import { fork, type ChildProcess } from 'child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import type { AppConfig } from './config'
import { getInputFolders } from '../shared/inputFolders'
import { appendAppLog } from './appLogger'

export type RecordingConsoleState = 'starting' | 'ready' | 'error'

export interface RecordingConsoleStatus {
  state: RecordingConsoleState
  url: string
  port: number
  bltOnline: boolean
  message: string
}

export interface RecordingRuntimePaths {
  appPath: string
  resourcesPath: string
  packaged: boolean
  userDataDir: string
}

export interface RecordingRuntimeConfig {
  port: number
  host: string
  auth: { token: string }
  blt: { base: string; timeoutMs?: number; appConfigPath?: string }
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

/**
 * 合并已有录播配置与合并 App 当前目录配置。
 * 目录只认合并 App 的输入/输出目录，避免两边各配一遍；端口固定为回环随机端口，不抢独立 8080。
 */
export function buildRecordingRuntimeConfig(
  existing: unknown,
  appConfig: AppConfig,
  userDataDir: string
): RecordingRuntimeConfig {
  const prev = isRecord(existing) ? existing : {}
  const prevBlt = isRecord(prev.blt) ? prev.blt : {}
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
    blt: {
      ...prevBlt,
      base: typeof prevBlt.base === 'string' && prevBlt.base ? prevBlt.base : 'http://127.0.0.1:18010',
      timeoutMs: typeof prevBlt.timeoutMs === 'number' ? prevBlt.timeoutMs : 20000,
    },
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
  bltOnline: false,
  message: '录播监控正在启动',
}
let starting: Promise<RecordingConsoleStatus> | null = null
let stopping = false
let logTail: string[] = []
let currentConfig: RecordingRuntimeConfig | null = null

function setError(message: string): void {
  status = { state: 'error', url: '', port: 0, bltOnline: false, message }
}

export async function probeBiliLiveTools(base: string): Promise<boolean> {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 1200)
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

function statusSnapshot(bltOnline: boolean): RecordingConsoleStatus {
  return { ...status, bltOnline }
}

function startInternal(paths: RecordingRuntimePaths, appConfig: AppConfig): Promise<RecordingConsoleStatus> {
  if (child && child.exitCode === null && status.state === 'ready') {
    return Promise.resolve(status)
  }
  stopping = false
  status = { state: 'starting', url: '', port: 0, bltOnline: false, message: '录播监控正在启动' }
  logTail = []

  const root = resolveRecordingConsoleRoot(paths)
  const entry = join(root, 'server.js')
  if (!existsSync(entry)) {
    setError(`找不到录播控制台入口：${entry}`)
    return Promise.resolve(status)
  }

  const dataDir = getRecordingConsoleDataDir(paths.userDataDir)
  const configPath = join(dataDir, 'config.json')
  let existing: unknown = null
  try {
    if (existsSync(configPath)) existing = JSON.parse(readFileSync(configPath, 'utf-8'))
  } catch {
    existing = null // 损坏的旧运行配置不阻塞启动，下面按当前 App 配置重建
  }
  const runtimeConfig = buildRecordingRuntimeConfig(existing, appConfig, paths.userDataDir)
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
          LAN_DASHBOARD_CONFIG: configPath,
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
      status = { state: 'ready', url, port, bltOnline: false, message: '' }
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

export async function startRecordingConsole(paths: RecordingRuntimePaths, appConfig: AppConfig): Promise<RecordingConsoleStatus> {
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

/** 查询状态时顺带探测 18010：引擎掉线不影响控制台加载，但要给用户明确提示。 */
export async function getRecordingConsoleStatus(): Promise<RecordingConsoleStatus> {
  const bltBase = currentConfig?.blt.base || 'http://127.0.0.1:18010'
  const bltOnline = await probeBiliLiveTools(bltBase)
  return statusSnapshot(bltOnline)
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
