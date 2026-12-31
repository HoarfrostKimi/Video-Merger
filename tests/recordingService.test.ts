import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  buildRecordingApiUrl,
  buildRecordingRuntimeConfig,
  getRecordingApiCacheStats,
  getRecordingConsoleDataDir,
  getRecordingConsoleStatus,
  invalidateRecordingApiCache,
  isTrustedRecordingUrl,
  notifyRecorderConfigChanged,
  parseReadyLine,
  probeRecorderEngine,
  requestRecordingApi,
  resolveRecordingConsoleRoot,
  startRecordingConsole,
  subscribeRecordingUpdates,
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
      { engine: { base: 'http://127.0.0.1:19010' }, recordRoots: ['D:\\old'], cacheDir: 'D:\\old-cache', port: 8080 },
      { inputFolders: ['D:\\A', 'D:\\B'], outputFolder: 'D:\\out' },
      userData
    )
    expect(cfg.port).toBe(0)
    expect(cfg.host).toBe('127.0.0.1')
    expect(cfg.recordRoots).toEqual(['D:\\A', 'D:\\B'])
    expect(cfg.mergedDir).toBe('D:\\out')
    expect(cfg.cacheDir).toBe(join(getRecordingConsoleDataDir(userData), 'cache'))
    expect(cfg.engine.base).toBe('http://127.0.0.1:19010')
    expect(cfg.mergerProxy.enabled).toBe(false)
    expect(resolveRecordingConsoleRoot({ appPath: 'C:\\app', resourcesPath: 'C:\\res', packaged: true }))
      .toBe(join('C:\\res', 'app.asar.unpacked', 'recording-console'))
  })

  it('探测录制引擎端口：能连上算在线，关闭后算离线', async () => {
    const srv = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as AddressInfo).port
    expect(await probeRecorderEngine(`http://127.0.0.1:${port}`)).toBe(true)
    await new Promise<void>((resolve) => srv.close(() => resolve()))
    expect(await probeRecorderEngine(`http://127.0.0.1:${port}`)).toBe(false)
  })

  it('IPC 代理路径白名单：只放行录播服务自身的 /api/ 路径', () => {
    const base = 'http://127.0.0.1:43123'
    expect(buildRecordingApiUrl(base, '/api/config')).toBe('http://127.0.0.1:43123/api/config')
    expect(buildRecordingApiUrl(base, '/api/videos?limit=5&offset=0')).toBe('http://127.0.0.1:43123/api/videos?limit=5&offset=0')
    expect(buildRecordingApiUrl(`${base}/`, '/api/rooms')).toBe('http://127.0.0.1:43123/api/rooms')
    const rejected: unknown[] = [
      '', '/', '/index.html', '/media/raw/xyz', '/go/merger', '/API/config',
      '//evil.example/api/x', 'http://evil.example/api/x', 'https://127.0.0.1:43123/api/x',
      '/api/../secret', '/api/rooms/..%5C..%5Cx', '/api/a\\b', '/api/x\nHeader: 1',
      '/api/x\u0000', `/api/${'a'.repeat(600)}`, 123, null, undefined,
    ]
    for (const bad of rejected) {
      expect(buildRecordingApiUrl(base, bad as string), `应拒绝 ${JSON.stringify(bad)}`).toBeNull()
    }
  })

  it('未就绪时 IPC 代理明确返回 503，不会连接任何地址', async () => {
    const r = await requestRecordingApi({ path: '/api/health' })
    expect(r.ok).toBe(false)
    expect(r.status).toBe(503)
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

  it('用随机回环端口启动，配置写入 userData，只提供纯本机 API 与媒体流，退出后不残留', async () => {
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
    expect(st.url).toBe(`http://127.0.0.1:${st.port}`)
    expect(isTrustedRecordingUrl(st.url, st.port)).toBe(true)

    const runtimeCfgPath = join(getRecordingConsoleDataDir(tmp), 'config.json')
    expect(existsSync(runtimeCfgPath)).toBe(true)
    const runtimeCfg = JSON.parse(readFileSync(runtimeCfgPath, 'utf-8'))
    expect(runtimeCfg.port).toBe(0)
    expect(runtimeCfg.host).toBe('127.0.0.1')
    expect(runtimeCfg.auth.token).toBe('')
    expect(runtimeCfg.mergerProxy.enabled).toBe(false)

    const configRes = await fetch(`http://127.0.0.1:${st.port}/api/config`)
    expect(configRes.status).toBe(200)
    const apiCfg = await configRes.json() as Record<string, any>
    expect(apiCfg.port).toBe(st.port)
    expect(apiCfg.recordRoots).toEqual([join(tmp, 'records')])
    expect(apiCfg.mergedDir).toBe(join(tmp, 'merged'))
    // 纯 API 版：不再暴露合并面板、局域网地址与网页口令标记
    expect(apiCfg).not.toHaveProperty('merger')
    expect(apiCfg).not.toHaveProperty('lan')
    expect(apiCfg).not.toHaveProperty('lanDetail')
    expect(apiCfg).not.toHaveProperty('authRequired')
    expect(apiCfg.hlsLimit).toBeGreaterThan(0)

    // 静态页面与旧前端/合并面板路由全部 404，不再返回 HTML
    for (const p of ['/', '/index.html', '/app.js', '/go/merger', '/some/client/path', '/api/merger/status']) {
      const res = await fetch(`http://127.0.0.1:${st.port}${p}`)
      expect(res.status, p).toBe(404)
      expect(res.headers.get('content-type') || '', p).not.toContain('text/html')
    }

    // 就绪后受控 IPC 代理：路径白名单、方法白名单、请求体上限、错误透传
    const proxied = await requestRecordingApi({ path: '/api/config' })
    expect(proxied.ok).toBe(true)
    expect(proxied.status).toBe(200)
    expect((proxied.data as { port: number }).port).toBe(st.port)
    expect((await requestRecordingApi({ method: 'get' as any, path: '/api/health' })).ok).toBe(true)

    for (const method of ['PATCH', 'TRACE', 'HEAD', 'CONNECT']) {
      const bad = await requestRecordingApi({ method: method as any, path: '/api/health' })
      expect(bad.ok, method).toBe(false)
      expect(bad.status, method).toBe(400)
    }
    for (const badPath of ['/', '/media/raw/abc', '/go/merger', 'http://127.0.0.1:1/api/config', '/api/../secret']) {
      const bad = await requestRecordingApi({ path: badPath })
      expect(bad.ok, badPath).toBe(false)
      expect(bad.status, badPath).toBe(400)
    }
    const tooBig = await requestRecordingApi({ method: 'POST', path: '/api/rooms', body: { pad: 'x'.repeat(70 * 1024) } })
    expect(tooBig.ok).toBe(false)
    expect(tooBig.status).toBe(413)
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const unserializable = await requestRecordingApi({ method: 'POST', path: '/api/rooms', body: circular })
    expect(unserializable.ok).toBe(false)
    expect(unserializable.status).toBe(400)
    const missing = await requestRecordingApi({ path: '/api/definitely-not-here' })
    expect(missing.ok).toBe(false)
    expect(missing.status).toBe(404)
    expect(missing.error).toBeTruthy()

    // ---- 主进程短缓存：命中、并发合并、force=1 直连、写操作失效 ----
    invalidateRecordingApiCache()
    const s0 = getRecordingApiCacheStats()
    expect(s0.size).toBe(0)

    // 同 key 并发 GET 只产生一次实际请求，另一个复用进行中的 Promise
    const [ov1, ov2] = await Promise.all([
      requestRecordingApi({ path: '/api/overview' }),
      requestRecordingApi({ path: '/api/overview' }),
    ])
    expect(ov1.ok).toBe(true)
    expect(ov2.ok).toBe(true)
    expect(ov1.data).toEqual(ov2.data)
    const s1 = getRecordingApiCacheStats()
    expect(s1.misses).toBe(s0.misses + 1)
    expect(s1.deduped).toBe(s0.deduped + 1)
    expect(s1.hits).toBe(s0.hits)
    expect(s1.size).toBe(1)

    // TTL 内再次请求直接命中缓存，不再打录播服务
    const ov3 = await requestRecordingApi({ path: '/api/overview' })
    expect(ov3.ok).toBe(true)
    expect(ov3.data).toEqual(ov1.data)
    const s2 = getRecordingApiCacheStats()
    expect(s2.hits).toBe(s1.hits + 1)
    expect(s2.misses).toBe(s1.misses)

    // force=1 跳过缓存直连，成功后清空缓存
    const forced = await requestRecordingApi({ path: '/api/rooms?force=1' })
    expect(forced.ok).toBe(true)
    const s3 = getRecordingApiCacheStats()
    expect(s3.misses).toBe(s2.misses + 1)
    expect(s3.hits).toBe(s2.hits)
    expect(s3.size).toBe(0)

    // 写操作（POST）成功后整体失效：之前的缓存不再命中
    const cfg1 = await requestRecordingApi({ path: '/api/config' })
    expect(cfg1.ok).toBe(true)
    expect(getRecordingApiCacheStats().size).toBe(1)
    const events: Array<{ type: string; at: number }> = []
    const unsubscribe = subscribeRecordingUpdates((event) => events.push(event))
    const write = await requestRecordingApi({ method: 'POST', path: '/api/rooms/resolve', body: { urls: [] } })
    expect(write.ok).toBe(true)
    expect(events.some((e) => e.type === 'data')).toBe(true)
    unsubscribe()
    const eventsAfterUnsub = events.length
    await requestRecordingApi({ method: 'POST', path: '/api/rooms/resolve', body: { urls: [] } })
    expect(events.length).toBe(eventsAfterUnsub)
    expect(getRecordingApiCacheStats().size).toBe(0)
    const beforeCfg = getRecordingApiCacheStats()
    const cfg2 = await requestRecordingApi({ path: '/api/config' })
    expect(cfg2.ok).toBe(true)
    expect(getRecordingApiCacheStats().misses).toBe(beforeCfg.misses + 1)
    expect(getRecordingApiCacheStats().hits).toBe(beforeCfg.hits)

    // 单测未配置内置引擎 token（引擎未启动）：不向 /reload 发请求，直接返回 false
    expect(await notifyRecorderConfigChanged()).toBe(false)

    const status = await getRecordingConsoleStatus()
    expect(status.state).toBe('ready')
    expect(typeof status.engineOnline).toBe('boolean') // 本机是否开着录制引擎不影响控制台自身就绪

    await stopRecordingConsole()
    await expect(fetch(`http://127.0.0.1:${st.port}/api/config`)).rejects.toThrow()
  })
})
