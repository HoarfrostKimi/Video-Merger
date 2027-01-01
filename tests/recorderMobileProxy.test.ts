import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 手机端录播控制代理集成合同：真实启动录播控制台（独立子进程）+ 控制服务器，
// 验证 /api/recorder/* 的 JSON 代理、鉴权、媒体/封面流式代理、路径穿越拦截与 SSE 推送。

const testEnv = vi.hoisted(() => ({
  dir: `${process.env.TEMP || '/tmp'}/vm-recorder-mobile-${process.pid}-${Math.random().toString(36).slice(2)}`
}))

vi.mock('electron', () => ({
  app: { getPath: () => testEnv.dir }
}))

const { loadConfig, saveConfig, invalidateConfigCache, getConfigPath } = await import('../src/main/config')
const {
  startControlServer, stopControlServer, getControlPort,
  setConfigCallbacks, clearControlSessions, rewriteRecorderMediaUrls
} = await import('../src/main/controlServer')
const {
  startRecordingConsole, stopRecordingConsole, getRecordingConsoleOrigin
} = await import('../src/main/recordingService')

setConfigCallbacks(loadConfig, saveConfig, invalidateConfigCache)

let tmp = ''
let consoleUrl = ''
let base = ''
let serverStarted = false

function writePlaintextConfig(password: string): void {
  writeFileSync(getConfigPath(), JSON.stringify({ controlPassword: password, inputFolder: 'D:/orig-in', outputFolder: 'D:/orig-out' }), 'utf-8')
  invalidateConfigCache()
}

function clearConfigFile(): void {
  const p = getConfigPath()
  if (existsSync(p)) rmSync(p, { force: true })
  invalidateConfigCache()
}

async function ensureServer(): Promise<void> {
  if (serverStarted) return
  await startControlServer(0)
  serverStarted = true
  base = `http://127.0.0.1:${getControlPort()}`
}

async function http(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { Connection: 'close', ...(opts.headers || {}) }
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  return fetch(base + path, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  })
}

/** 原始路径请求：绕过客户端 URL 规范化，用来验证 ../ 与 %2e%2e 穿越拦截 */
function rawRequest(rawPath: string, method = 'GET', headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: getControlPort(), path: rawPath, method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(Buffer.from(c)))
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        body: Buffer.concat(chunks).toString('utf8'),
        headers: (res.headers || {}) as Record<string, unknown>
      }))
    })
    req.on('error', reject)
    req.end()
  })
}

async function login(password = 'mobilePass123'): Promise<string> {
  const res = await http('POST', '/api/login', { body: { password } })
  expect(res.status).toBe(200)
  const data = await res.json()
  return data.token
}

beforeAll(async () => {
  mkdirSync(testEnv.dir, { recursive: true })
  tmp = mkdtempSync(join(tmpdir(), 'vm-rec-mobile-'))
  mkdirSync(join(tmp, 'records'), { recursive: true })
  mkdirSync(join(tmp, 'merged'), { recursive: true })
  const st = await startRecordingConsole(
    { appPath: process.cwd(), resourcesPath: '', packaged: false, userDataDir: join(tmp, 'userdata') },
    { inputFolders: [join(tmp, 'records')], outputFolder: join(tmp, 'merged') }
  )
  expect(st.state).toBe('ready')
  consoleUrl = st.url
}, 30000)

beforeEach(() => {
  stopControlServer()
  serverStarted = false
  clearControlSessions()
  clearConfigFile()
})

afterAll(async () => {
  stopControlServer()
  clearControlSessions()
  await stopRecordingConsole()
  if (tmp && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  if (existsSync(testEnv.dir)) rmSync(testEnv.dir, { recursive: true, force: true })
})

describe('手机端录播控制代理 /api/recorder/*', () => {
  it('未开启密码：overview / rooms / videos 经代理返回 200 且结构正确；控制台源地址已导出', async () => {
    await ensureServer()
    expect(getRecordingConsoleOrigin()).toBe(consoleUrl)

    const overview = await http('GET', '/api/recorder/overview')
    expect(overview.status).toBe(200)
    expect(overview.headers.get('content-type') || '').toContain('application/json')
    const ov = await overview.json() as Record<string, any>
    expect(ov.rooms).toBeTruthy()
    expect(typeof ov.rooms.total).toBe('number')
    expect(ov.library).toBeTruthy()

    const rooms = await http('GET', '/api/recorder/rooms')
    expect(rooms.status).toBe(200)
    const rm = await rooms.json() as Record<string, any>
    expect(Array.isArray(rm.list)).toBe(true)

    // force=1 透传给控制台，引擎离线时也返回 200 + error 字段（而不是 500）
    const roomsForce = await http('GET', '/api/recorder/rooms?force=1')
    expect(roomsForce.status).toBe(200)
    const rf = await roomsForce.json() as Record<string, any>
    expect(Array.isArray(rf.list)).toBe(true)
    expect('error' in rf).toBe(true)

    const videos = await http('GET', '/api/recorder/videos?limit=5')
    expect(videos.status).toBe(200)
    const vd = await videos.json() as Record<string, any>
    expect(Array.isArray(vd.list)).toBe(true)
    expect(vd.limit).toBe(5)
    expect(typeof vd.total).toBe('number')

    // 未知子路由 404；非法 id 400（不把它拼进控制台路径）
    expect((await http('GET', '/api/recorder/not-a-route')).status).toBe(404)
    expect((await http('PUT', '/api/recorder/rooms/bad.id', { body: { remarks: 'x' } })).status).toBe(400)
    expect((await http('GET', '/api/recorder/videos/a.b/play')).status).toBe(400)
  })

  it('分段秒开清单 / 文件清单路由转发到控制台；手机端 mpegts 脚本可被同源加载', async () => {
    await ensureServer()

    // 不存在的场次由控制台返回它自己的错误文案（而不是代理层的 "Not found"），证明路由已转发
    const seg = await http('GET', '/api/recorder/videos/not-exist/segments')
    expect(seg.status).toBe(404)
    expect(String((await seg.json() as Record<string, any>).error || '')).toContain('场次')

    const files = await http('GET', '/api/recorder/videos/not-exist/files')
    expect(files.status).toBe(404)
    expect(String((await files.json() as Record<string, any>).error || '')).toContain('场次')

    // 分段回放的 FLV/TS 解码库：随主进程打包的 mpegts.js 原样提供给手机浏览器
    const lib = await http('GET', '/mobile-assets/mpegts.js')
    expect(lib.status).toBe(200)
    expect(lib.headers.get('content-type') || '').toContain('application/javascript')
    const text = await lib.text()
    expect(text.length).toBeGreaterThan(10000)
    expect(text).toContain('createPlayer')
  })

  it('媒体票据可替代 Cookie/X-Token 访问录播媒体（原生 video 不带 Cookie 场景）；错配路径拒绝', async () => {
    writePlaintextConfig('mobilePass123')
    await ensureServer()
    const token = await login('mobilePass123')

    expect((await http('POST', '/api/media-ticket', { body: { resource: '/api/recorder/media/hls/nokey/seg.ts' } })).status).toBe(401)
    const r = await http('POST', '/api/media-ticket', {
      headers: { 'X-Token': token },
      body: { resource: '/api/recorder/media/hls/nokey/seg.ts' }
    })
    expect(r.status).toBe(200)
    const { ticket } = await r.json() as { ticket: string }
    expect(ticket).toMatch(/^[0-9a-f]{48}$/)

    // 放行到控制台（文件不存在由控制台回 404，而不是被鉴权拦成 401）
    const media = await http('GET', `/api/recorder/media/hls/nokey/seg.ts?mt=${ticket}`)
    expect(media.status).toBe(404)
    // 票据绑定媒体路径：换别的路径/换别的分段不能复用
    expect((await http('GET', `/api/recorder/media/hls/other/seg.ts?mt=${ticket}`)).status).toBe(401)
  })

  it('设置密码后未登录一律 401；登录后 X-Token / Cookie 均可访问，媒体未授权返回 text 401', async () => {
    writePlaintextConfig('mobilePass123')
    await ensureServer()

    const noAuth = await http('GET', '/api/recorder/overview')
    expect(noAuth.status).toBe(401)
    expect((await noAuth.json() as Record<string, any>).error).toBeTruthy()

    expect((await http('GET', '/api/recorder/events')).status).toBe(401)
    expect((await http('GET', '/api/recorder/videos/not-exist/thumb')).status).toBe(401)

    const mediaNoAuth = await http('GET', '/api/recorder/media/hls/nokey/seg.ts')
    expect(mediaNoAuth.status).toBe(401)
    expect(mediaNoAuth.headers.get('content-type') || '').toContain('text/plain')
    expect(await mediaNoAuth.text()).not.toContain('seg')

    const token = await login('mobilePass123')
    expect(token).toMatch(/^[0-9a-f]{64}$/)

    const viaHeader = await http('GET', '/api/recorder/overview', { headers: { 'X-Token': token } })
    expect(viaHeader.status).toBe(200)
    expect((await viaHeader.json() as Record<string, any>).rooms).toBeTruthy()

    const viaCookie = await http('GET', '/api/recorder/rooms', { headers: { Cookie: 'vmSession=' + token } })
    expect(viaCookie.status).toBe(200)

    // 登录后媒体代理放行：不存在分片由控制台回 404（不是 401/500）
    const mediaAuthed = await http('GET', '/api/recorder/media/hls/nokey/seg.ts', { headers: { 'X-Token': token } })
    expect(mediaAuthed.status).toBe(404)

    // 写路由同样要求会话
    expect((await http('POST', '/api/recorder/rooms/resolve', { body: { urls: [] } })).status).toBe(401)
    const writeAuthed = await http('POST', '/api/recorder/rooms/resolve', { headers: { 'X-Token': token }, body: { urls: [] } })
    expect(writeAuthed.status).toBe(200)
    expect((await writeAuthed.json() as Record<string, any>).results).toEqual([])
  })

  it('媒体路径穿越（../、%2e%2e、编码反斜杠、空段）被拒，不转发到控制台、不泄露 200', async () => {
    await ensureServer()
    const badPaths = [
      '/api/recorder/media/../api/config',
      '/api/recorder/media/%2e%2e/api/config',
      '/api/recorder/media/%2e%2e%2fapi%2fconfig',
      '/api/recorder/media/a%5Cb',
      '/api/recorder/media//hls/x',
      '/api/recorder/media/',
    ]
    for (const p of badPaths) {
      const r = await rawRequest(p)
      expect([400, 404], `${p} → ${r.status}`).toContain(r.status)
      expect(r.body, p).not.toContain('recordRoots')
      expect(r.body, p).not.toContain('mergedDir')
    }

    // 合法形态但资源不存在：控制台 404 JSON 原样透传，不是 500
    const missing = await rawRequest('/api/recorder/media/mp4/notexist')
    expect(missing.status).toBe(404)
    const missingHls = await rawRequest('/api/recorder/media/hls/nokey/seg.ts', 'GET', { Range: 'bytes=0-3' })
    expect(missingHls.status).toBe(404)
    const head = await rawRequest('/api/recorder/media/hls/nokey/seg.ts', 'HEAD')
    expect(head.status).toBe(404)
  })

  it('封面与媒体代理失败时返回合理状态（不存在场次 404，不 500）', async () => {
    await ensureServer()
    const thumb = await http('GET', '/api/recorder/videos/not-exist/thumb')
    expect(thumb.status).toBe(404)
    expect((await thumb.json() as Record<string, any>).error).toBeTruthy()

    const play = await http('GET', '/api/recorder/videos/not-exist/play')
    expect(play.status).toBe(404)
    expect((await play.json() as Record<string, any>).error).toBeTruthy()

    const follow = await http('POST', '/api/recorder/videos/not-exist/follow')
    expect([400, 404]).toContain(follow.status)
  })

  it('SSE /api/recorder/events：立即收到 connected，写操作后推送 data 事件', async () => {
    await ensureServer()
    const ctrl = new AbortController()
    const res = await fetch(base + '/api/recorder/events', { headers: { Accept: 'text/event-stream' }, signal: ctrl.signal })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type') || '').toContain('text/event-stream')
    expect(res.headers.get('cache-control')).toBe('no-cache')
    expect(res.headers.get('x-accel-buffering')).toBe('no')

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let acc = ''
    const pumpUntil = async (pred: (text: string) => boolean, timeoutMs = 6000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (!pred(acc)) {
        const remain = deadline - Date.now()
        if (remain <= 0) throw new Error('SSE 读取超时，已收到: ' + JSON.stringify(acc))
        let timer: NodeJS.Timeout | null = null
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('SSE 读取超时，已收到: ' + JSON.stringify(acc))), remain)
        })
        let chunk: ReadableStreamReadResult<Uint8Array>
        try {
          chunk = await Promise.race([reader.read(), timeoutPromise])
        } finally {
          if (timer) clearTimeout(timer)
        }
        if (chunk.done) break
        acc += decoder.decode(chunk.value, { stream: true })
      }
    }

    try {
      await pumpUntil((t) => t.includes(': connected'))
      expect(acc.startsWith(': connected\n\n')).toBe(true)

      // 触发一次写操作（requestRecordingApi 成功后 emit 推送事件）
      const trigger = await http('POST', '/api/recorder/rooms/resolve', { body: { urls: [] } })
      expect(trigger.status).toBe(200)
      expect((await trigger.json() as Record<string, any>).results).toEqual([])

      await pumpUntil((t) => /(^|\n)data: \{/.test(t))
      const dataLine = acc.split('\n').find((line) => line.startsWith('data: '))
      expect(dataLine).toBeTruthy()
      const event = JSON.parse(dataLine!.slice('data: '.length)) as { type: string; at: number }
      expect(event.type).toBe('data')
      expect(typeof event.at).toBe('number')
    } finally {
      try { await reader.cancel() } catch { /* 已关闭 */ }
      ctrl.abort()
    }
  })

  it('媒体流代理透传 Range 与关键响应头（206/200/416 由控制台原样透传）', async () => {
    await ensureServer()
    // 在合并输出目录放一个假成品：录像库扫到后 /media/raw/:id 走 sendFile（支持 Range），不依赖 ffmpeg
    writeFileSync(join(tmp, 'merged', '20260101_120000_rangeprobe.mp4'), Buffer.from('0123456789'))
    const listRes = await http('GET', '/api/recorder/videos?force=1')
    expect(listRes.status).toBe(200)
    const listData = await listRes.json() as Record<string, any>
    const item = (listData.list as Array<Record<string, any>>).find((v) => String(v.base || v.title || '').includes('rangeprobe'))
      || (listData.list as Array<Record<string, any>>)[0]
    expect(item).toBeTruthy()
    const id = String(item!.id)

    const rawUrl = `/api/recorder/media/raw/${id}?file=0`
    const full = await http('GET', rawUrl)
    expect(full.status).toBe(200)
    expect(full.headers.get('content-type')).toBe('video/mp4')
    expect(full.headers.get('content-length')).toBe('10')
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(await full.text()).toBe('0123456789')

    const partial = await http('GET', rawUrl, { headers: { Range: 'bytes=2-5' } })
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(partial.headers.get('content-length')).toBe('4')
    expect(await partial.text()).toBe('2345')

    const badRange = await http('GET', rawUrl, { headers: { Range: 'bytes=50-60' } })
    expect(badRange.status).toBe(416)
    expect(badRange.headers.get('content-range')).toBe('bytes */10')
  })

  it('响应中的 /media/ URL 递归改写为 /api/recorder/media/（用于 play/follow/live）', () => {
    const input = {
      mode: 'mp4',
      url: '/media/mp4/abc123?v=file1',
      ready: true,
      nested: [
        { url: '/media/hls/key1/index.m3u8', key: 'key1' },
        '/media/raw/abc123?file=0',
        'plain-string',
        42,
        null,
        '/api/config',
        'http://127.0.0.1:1/media/x',
      ],
    }
    expect(rewriteRecorderMediaUrls(input)).toEqual({
      mode: 'mp4',
      url: '/api/recorder/media/mp4/abc123?v=file1',
      ready: true,
      nested: [
        { url: '/api/recorder/media/hls/key1/index.m3u8', key: 'key1' },
        '/api/recorder/media/raw/abc123?file=0',
        'plain-string',
        42,
        null,
        '/api/config',
        'http://127.0.0.1:1/media/x',
      ],
    })
  })
})
