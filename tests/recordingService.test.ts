import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { JSDOM } from 'jsdom'
import type { AddressInfo } from 'node:net'
import {
  buildRecordingRuntimeConfig,
  getRecordingConsoleDataDir,
  getRecordingConsoleStatus,
  isTrustedRecordingUrl,
  parseReadyLine,
  probeBiliLiveTools,
  resolveRecordingConsoleRoot,
  startRecordingConsole,
  stopRecordingConsole,
} from '../src/main/recordingService'

describe('recording console runtime helpers', () => {
  it('解析子进程 READY 行与回环地址校验', () => {
    expect(parseReadyLine('__RECORDING_CONSOLE_READY__ {"port":43123,"host":"127.0.0.1"}')).toBe(43123)
    expect(parseReadyLine('__RECORDING_CONSOLE_READY__ {"port":0}')).toBeNull()
    expect(parseReadyLine('普通日志')).toBeNull()
    expect(isTrustedRecordingUrl('http://127.0.0.1:43123/?embed=1', 43123)).toBe(true)
    expect(isTrustedRecordingUrl('http://localhost:43123/?embed=1', 43123)).toBe(false)
    expect(isTrustedRecordingUrl('https://127.0.0.1:43123/?embed=1', 43123)).toBe(false)
    expect(isTrustedRecordingUrl('http://127.0.0.1:43123/?embed=1', 43124)).toBe(false)
  })

  it('目录跟随合并 App 配置，运行数据全部进 userData，合并反代关闭', () => {
    const userData = join(tmpdir(), 'vm-rec-userdata-unit')
    const cfg = buildRecordingRuntimeConfig(
      { blt: { base: 'http://127.0.0.1:19010' }, recordRoots: ['D:\\old'], cacheDir: 'D:\\old-cache', port: 8080 },
      { inputFolders: ['D:\\A', 'D:\\B'], outputFolder: 'D:\\out' },
      userData
    )
    expect(cfg.port).toBe(0)
    expect(cfg.host).toBe('127.0.0.1')
    expect(cfg.recordRoots).toEqual(['D:\\A', 'D:\\B'])
    expect(cfg.mergedDir).toBe('D:\\out')
    expect(cfg.cacheDir).toBe(join(getRecordingConsoleDataDir(userData), 'cache'))
    expect(cfg.blt.base).toBe('http://127.0.0.1:19010')
    expect(cfg.mergerProxy.enabled).toBe(false)
    expect(resolveRecordingConsoleRoot({ appPath: 'C:\\app', resourcesPath: 'C:\\res', packaged: true }))
      .toBe(join('C:\\res', 'app.asar.unpacked', 'recording-console'))
  })

  it('探测 biliLive-tools 端口：能连上算在线，关闭后算离线', async () => {
    const srv = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as AddressInfo).port
    expect(await probeBiliLiveTools(`http://127.0.0.1:${port}`)).toBe(true)
    await new Promise<void>((resolve) => srv.close(() => resolve()))
    expect(await probeBiliLiveTools(`http://127.0.0.1:${port}`)).toBe(false)
  })
})

describe('内置录播控制台真实子进程', () => {
  let tmp = ''

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'vm-rec-service-'))
    mkdirSync(join(tmp, 'records'), { recursive: true })
    mkdirSync(join(tmp, 'merged'), { recursive: true })
  })

  afterAll(async () => {
    await stopRecordingConsole()
    if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('用随机回环端口启动，配置写入 userData，内嵌页面可取到，退出后不残留', async () => {
    const st = await startRecordingConsole(
      {
        appPath: process.cwd(),
        resourcesPath: '',
        packaged: false,
        userDataDir: tmp,
      },
      {
        inputFolders: [join(tmp, 'records')],
        outputFolder: join(tmp, 'merged'),
      }
    )
    expect(st.state).toBe('ready')
    expect(st.port).toBeGreaterThan(0)
    expect(isTrustedRecordingUrl(st.url, st.port)).toBe(true)

    const runtimeCfgPath = join(getRecordingConsoleDataDir(tmp), 'config.json')
    expect(existsSync(runtimeCfgPath)).toBe(true)
    const runtimeCfg = JSON.parse(readFileSync(runtimeCfgPath, 'utf-8'))
    expect(runtimeCfg.port).toBe(0)
    expect(runtimeCfg.host).toBe('127.0.0.1')
    expect(runtimeCfg.mergerProxy.enabled).toBe(false)

    const configRes = await fetch(`http://127.0.0.1:${st.port}/api/config`)
    expect(configRes.status).toBe(200)
    const apiCfg = await configRes.json() as { port: number; recordRoots: string[]; mergedDir: string; merger: { proxyPort: number | null } }
    expect(apiCfg.port).toBe(st.port)
    expect(apiCfg.recordRoots).toEqual([join(tmp, 'records')])
    expect(apiCfg.mergedDir).toBe(join(tmp, 'merged'))
    expect(apiCfg.merger.proxyPort).toBeNull()

    const page = await (await fetch(st.url)).text()
    expect(page).toContain("get('embed')==='1'")
    expect(page).toContain('only-standalone')
    // 内嵌模式要把页签吸顶在顶部：导航节点必须在 main 之前，否则 sticky 只会停在长列表末尾。
    const dom = new JSDOM(page)
    const doc = dom.window.document
    const nav = doc.querySelector('nav.tabbar')
    const main = doc.querySelector('main#main')
    expect(nav && main).toBeTruthy()
    expect(nav!.compareDocumentPosition(main!) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    const status = await getRecordingConsoleStatus()
    expect(status.state).toBe('ready')
    expect(typeof status.bltOnline).toBe('boolean') // 本机是否开着 biliLive-tools 不影响控制台自身就绪

    await stopRecordingConsole()
    await expect(fetch(`http://127.0.0.1:${st.port}/api/config`)).rejects.toThrow()
  })
})
