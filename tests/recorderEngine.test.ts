import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg'
import {
  RECORDER_DEFAULTS,
  sanitizeRecorderConfig,
  maskRecorderSecrets
} from '../src/shared/recorderConfig'
import { sanitizeConfigPatch } from '../src/main/configUtils'
import {
  getRecorderDataDir,
  getRecordingConsoleStatus,
  startRecordingConsole,
  stopRecordingConsole
} from '../src/main/recordingService'

const FFMPEG_PATH = ffmpegInstaller.path.replace(/app\.asar(?!\.unpacked)/, 'app.asar.unpacked')

describe('录播配置模型与校验', () => {
  it('默认值覆盖录制开关/目录/命名/画质格式/重试范围', () => {
    const cfg = sanitizeRecorderConfig({})
    expect(cfg).toEqual(RECORDER_DEFAULTS)
    expect(cfg.autoRecord).toBe(true)
    expect(cfg.nameRule).toContain('{platform}')
    expect(cfg.recorderType).toBe('bililive')
  })

  it('钳制数值、收敛枚举、丢弃未知字段与不支持引擎', () => {
    const cfg = sanitizeRecorderConfig({
      autoRecord: false,
      checkInterval: 1,
      maxThreadCount: 999,
      waitTime: -5,
      segment: 99999,
      qualityRetry: 99,
      videoFormat: 'avi',
      recorderType: 'bililive',
      debugLevel: 'loud',
      savePath: '  D:\\records  ',
      unknownKey: 'x',
      douyin: { quality: 'origin', cookie: 'ttwid=secret', formatName: 'hls', checkInterval: 99999 }
    })
    expect(cfg.autoRecord).toBe(false)
    expect(cfg.checkInterval).toBe(5)
    expect(cfg.maxThreadCount).toBe(32)
    expect(cfg.waitTime).toBe(0)
    expect(cfg.segment).toBe(1440)
    expect(cfg.qualityRetry).toBe(20)
    expect(cfg.videoFormat).toBe('auto')
    expect(cfg.recorderType).toBe('bililive')
    expect(cfg.debugLevel).toBe('none')
    expect(cfg.savePath).toBe('D:\\records')
    expect(cfg.douyin.cookie).toBe('ttwid=secret')
    expect(cfg.douyin.formatName).toBe('hls')
    expect(cfg.douyin.checkInterval).toBe(3600)
    expect(cfg).not.toHaveProperty('unknownKey')
  })

  it('configUtils 放行 recorder 块并脱敏日志副本，HTTP 模式仍不允许改了录播设置', () => {
    const patch = sanitizeConfigPatch({
      recorder: { ...RECORDER_DEFAULTS, douyin: { ...RECORDER_DEFAULTS.douyin, cookie: 'ttwid=secret' } }
    })
    expect((patch.recorder as typeof RECORDER_DEFAULTS).douyin.cookie).toBe('ttwid=secret')
    expect(maskRecorderSecrets(patch.recorder as typeof RECORDER_DEFAULTS).douyin.cookie).toBe('***')
    const httpPatch = sanitizeConfigPatch({ recorder: RECORDER_DEFAULTS, autoOpenFolder: true }, { http: true })
    expect(httpPatch).not.toHaveProperty('recorder')
    expect(httpPatch.autoOpenFolder).toBe(true)
  })
})

describe('内置录制引擎常驻进程', () => {
  let tmp = ''

  afterAll(async () => {
    await stopRecordingConsole()
    if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('控制台启动时拉起/复用后台引擎，关闭控制台后引擎继续存活，可优雅停止', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'vm-engine-svc-'))
    mkdirSync(join(tmp, 'records'), { recursive: true })
    const appConfigPath = join(tmp, 'config.json')
    const appConfig = {
      inputFolders: [join(tmp, 'records')],
      recorder: sanitizeRecorderConfig({ autoRecord: false, checkInterval: 20, maxThreadCount: 2, waitTime: 100, segment: 90 })
    }
    writeFileSync(appConfigPath, JSON.stringify(appConfig, null, 2))
    // 预置一个暂停监控的房间：启动不访问外网，只验证引擎加载房间并经控制台 /api/rooms 暴露
    const recDir = getRecorderDataDir(tmp)
    mkdirSync(recDir, { recursive: true })
    writeFileSync(join(recDir, 'rooms.json'), JSON.stringify({
      version: 1,
      rooms: [{ id: 'fake-room', providerId: 'DouYin', channelId: 'fake-0001', remarks: '假房间', disableAutoCheck: true, extra: {} }]
    }))

    const st = await startRecordingConsole(
      {
        appPath: process.cwd(),
        resourcesPath: '',
        packaged: false,
        userDataDir: tmp,
        appConfigPath,
        ffmpegPath: FFMPEG_PATH,
        bililivePath: join(process.cwd(), 'resources/bin/BililiveRecorder.Cli.exe'),
        mesioPath: join(process.cwd(), 'resources/bin/mesio.exe'),
      },
      appConfig
    )
    expect(st.state).toBe('ready')

    const daemonPath = join(recDir, 'daemon.json')
    expect(existsSync(daemonPath)).toBe(true)
    const daemon = JSON.parse(readFileSync(daemonPath, 'utf-8')) as { port: number; token: string; pid: number }
    expect(daemon.port).toBeGreaterThan(0)
    expect(daemon.token.length).toBeGreaterThan(8)

    const engineBase = `http://127.0.0.1:${daemon.port}`
    // 专用引擎已复制到 userData 可写目录，避免日志写进安装资源目录
    const cliCopies = existsSync(join(recDir, 'bin')) ? readdirSync(join(recDir, 'bin')) : []
    expect(cliCopies.length).toBeGreaterThan(0)
    expect(existsSync(join(recDir, 'bin', cliCopies[0], 'BililiveRecorder.Cli.exe'))).toBe(true)
    const health = await (await fetch(`${engineBase}/`)).json() as Record<string, unknown>
    expect(health.ok).toBe(true)
    expect(health).not.toHaveProperty('rooms')
    const metricsRes = await fetch(`${engineBase}/metrics`, { headers: { Authorization: daemon.token } })
    expect(metricsRes.status).toBe(200)
    const metrics = await metricsRes.json() as Record<string, unknown>
    expect(metrics.ok).toBe(true)
    expect(typeof metrics.rssMB).toBe('number')
    expect(typeof metrics.eventLoopDelayP99Ms).toBe('number')
    expect((await fetch(`${engineBase}/metrics`)).status).toBe(401)
    const reloadRes = await fetch(`${engineBase}/reload`, { method: 'POST', headers: { Authorization: daemon.token } })
    expect(reloadRes.status).toBe(200)

    const roomsRes = await fetch(`http://127.0.0.1:${st.port}/api/rooms`)
    expect(roomsRes.status).toBe(200)
    const roomsJson = await roomsRes.json() as { list: Array<{ id: string; remarks: string; autoCheck: boolean }> }
    expect(roomsJson.list).toHaveLength(1)
    expect(roomsJson.list[0].remarks).toBe('假房间')
    expect(roomsJson.list[0].autoCheck).toBe(false)

    // 关闭控制台（等价于 App 退出）后录制引擎仍在后台运行
    await stopRecordingConsole()
    expect((await fetch(`${engineBase}/`)).status).toBe(200)

    // 再次启动复用了同一个 daemon，不重复拉起
    const st2 = await startRecordingConsole(
      {
        appPath: process.cwd(), resourcesPath: '', packaged: false, userDataDir: tmp,
        appConfigPath, ffmpegPath: FFMPEG_PATH,
        bililivePath: join(process.cwd(), 'resources/bin/BililiveRecorder.Cli.exe'),
        mesioPath: join(process.cwd(), 'resources/bin/mesio.exe'),
      },
      appConfig
    )
    expect(st2.state).toBe('ready')
    const daemon2 = JSON.parse(readFileSync(daemonPath, 'utf-8')) as { pid: number; port: number }
    expect(daemon2.pid).toBe(daemon.pid)
    expect(daemon2.port).toBe(daemon.port)

    // 测试收尾：优雅停掉常驻引擎
    await fetch(`${engineBase}/shutdown`, { method: 'POST', headers: { Authorization: daemon.token } })
    const deadline = Date.now() + 5000
    let alive = true
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${engineBase}/`)
        if (!res.ok) { alive = false; break }
      } catch { alive = false; break }
      await new Promise((r) => setTimeout(r, 150))
    }
    expect(alive).toBe(false)
  }, 30000)
})

describe('录制引擎崩溃自动恢复', () => {
  let tmp = ''

  afterAll(async () => {
    await stopRecordingConsole()
    if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('引擎被杀后监督器自动拉起新 daemon 并重启控制台连接', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'vm-engine-supervisor-'))
    mkdirSync(join(tmp, 'records'), { recursive: true })
    const appConfigPath = join(tmp, 'config.json')
    const appConfig = {
      inputFolders: [join(tmp, 'records')],
      recorder: sanitizeRecorderConfig({ autoRecord: false, checkInterval: 20, maxThreadCount: 2, waitTime: 100 })
    }
    writeFileSync(appConfigPath, JSON.stringify(appConfig, null, 2))
    const recDir = getRecorderDataDir(tmp)
    mkdirSync(recDir, { recursive: true })
    const st = await startRecordingConsole(
      {
        appPath: process.cwd(), resourcesPath: '', packaged: false, userDataDir: tmp,
        appConfigPath, ffmpegPath: FFMPEG_PATH,
        bililivePath: join(process.cwd(), 'resources/bin/BililiveRecorder.Cli.exe'),
        mesioPath: join(process.cwd(), 'resources/bin/mesio.exe'),
        supervisorIntervalMs: 300,
      },
      appConfig
    )
    expect(st.state).toBe('ready')
    const daemonPath = join(recDir, 'daemon.json')
    const first = JSON.parse(readFileSync(daemonPath, 'utf-8')) as { pid: number; port: number }

    // 模拟引擎进程崩溃（Windows 上重试确保进程被杀掉）
    for (let i = 0; i < 10; i++) {
      try { process.kill(first.pid, 'SIGKILL') } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 150))
      try { process.kill(first.pid, 0) } catch { break }
    }

    const deadline = Date.now() + 20000
    let second: { pid: number; port: number } | null = null
    while (Date.now() < deadline) {
      try {
        const cur = JSON.parse(readFileSync(daemonPath, 'utf-8')) as { pid: number; port: number }
        if (cur.pid !== first.pid) {
          const status = await getRecordingConsoleStatus()
          if (status.state === 'ready' && status.engineOnline) { second = cur; break }
        }
      } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 200))
    }
    expect(second).not.toBeNull()
    expect(second!.pid).not.toBe(first.pid)

    // 收尾：停掉新引擎，避免测试残留后台进程
    const daemon = JSON.parse(readFileSync(daemonPath, 'utf-8')) as { port: number; token: string }
    await fetch(`http://127.0.0.1:${daemon.port}/shutdown`, { method: 'POST', headers: { Authorization: daemon.token } }).catch(() => {})
    await new Promise((r) => setTimeout(r, 800))
  }, 30000)
})
