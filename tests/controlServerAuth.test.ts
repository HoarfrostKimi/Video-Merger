import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { verifyPassword, isPasswordHash } from '../src/main/authUtils'

const testEnv = vi.hoisted(() => ({
  dir: `${process.env.TEMP || '/tmp'}/vm-control-auth-${process.pid}-${Math.random().toString(36).slice(2)}`
}))

vi.mock('electron', () => ({
  app: { getPath: () => testEnv.dir }
}))

const { loadConfig, saveConfig, invalidateConfigCache, getConfigPath } = await import('../src/main/config')
const {
  startControlServer, stopControlServer, getControlPort,
  setConfigCallbacks, clearControlSessions, getMobileHtml, clearVideoFileCache
} = await import('../src/main/controlServer')

setConfigCallbacks(loadConfig, saveConfig, invalidateConfigCache)

let base = ''
let serverStarted = false

async function ensureServer(): Promise<void> {
  if (serverStarted) return
  await startControlServer(0)
  serverStarted = true
  base = `http://127.0.0.1:${getControlPort()}`
}

function writePlaintextConfig(password: string): void {
  const path = getConfigPath()
  writeFileSync(path, JSON.stringify({ controlPassword: password, inputFolder: 'D:/orig-in', outputFolder: 'D:/orig-out' }), 'utf-8')
  invalidateConfigCache()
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

async function login(password = 'mySecret123'): Promise<{ token: string; setCookie: string }> {
  const res = await http('POST', '/api/login', { body: { password } })
  expect(res.status).toBe(200)
  const data = await res.json()
  return { token: data.token, setCookie: res.headers.get('set-cookie') || '' }
}

beforeEach(async () => {
  stopControlServer()
  serverStarted = false
  clearControlSessions()
  mkdirSync(testEnv.dir, { recursive: true })
  const p = getConfigPath()
  if (existsSync(p)) rmSync(p, { force: true })
  invalidateConfigCache()
})

afterAll(async () => {
  stopControlServer()
  clearControlSessions()
  if (existsSync(testEnv.dir)) rmSync(testEnv.dir, { recursive: true, force: true })
})

describe('控制服务器认证、CORS 与白名单集成合同', () => {
  it('未登录拒绝 API；所有响应无 ACAO:*；跨源预检不放行来源头', async () => {
    writePlaintextConfig('mySecret123')
    await ensureServer()

    expect((await http('GET', '/api/status')).status).toBe(401)
    expect((await http('POST', '/api/config', { body: { runInBackground: true } })).status).toBe(401)

    const opt = await http('OPTIONS', '/api/config', { headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } })
    expect(opt.headers.get('access-control-allow-origin')).toBeNull()
    expect(opt.headers.get('access-control-allow-headers')).toBeNull()

    const home = await http('GET', '/')
    expect(home.status).toBe(200)
    expect(home.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('/api/auth-status 不能用密码本身当 token，也不回显 token，无法旁路猜密码', async () => {
    writePlaintextConfig('mySecret123')
    await ensureServer()

    const r = await http('GET', '/api/auth-status', { headers: { 'X-Token': 'mySecret123' } })
    expect(r.status).toBe(200)
    const d = await r.json()
    expect(d).toEqual({ needPassword: true, valid: false })

    for (const guess of ['a', '123456', 'mySecret12', 'mySecret1234']) {
      const res = await http('GET', '/api/auth-status', { headers: { 'X-Token': guess } })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ needPassword: true, valid: false })
    }
  })

  it('登录返回随机 Session Token（不等于密码）与 HttpOnly Cookie，支持 Cookie 或 X-Token 鉴权', async () => {
    writePlaintextConfig('mySecret123')
    await ensureServer()

    const bad = await http('POST', '/api/login', { body: { password: 'wrong-pass' } })
    expect(bad.status).toBe(401)

    const { token, setCookie } = await login('mySecret123')
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(token).not.toBe('mySecret123')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Strict')
    expect(setCookie).not.toContain('mySecret123')

    // 会话 Cookie 值与 JSON token 一致（供 <video> 自动携带），且不是密码
    expect(setCookie).toContain('vmSession=' + token)

    expect((await http('GET', '/api/status', { headers: { 'X-Token': token } })).status).toBe(200)
    const cookieOnly = await http('GET', '/api/status', { headers: { Cookie: 'vmSession=' + token } })
    expect(cookieOnly.status).toBe(200)
    expect(cookieOnly.headers.get('access-control-allow-origin')).toBeNull()

    const st = await http('GET', '/api/auth-status', { headers: { Cookie: 'vmSession=' + token } })
    expect(await st.json()).toEqual({ needPassword: true, valid: true })
  })

  it('旧版明文密码首次登录成功后自动迁移为 scrypt 哈希落盘', async () => {
    writePlaintextConfig('legacyPlain456')
    await ensureServer()

    await login('legacyPlain456')
    const saved = loadConfig().controlPassword || ''
    expect(isPasswordHash(saved)).toBe(true)
    expect(verifyPassword('legacyPlain456', saved)).toBe(true)
    expect(verifyPassword('wrong', saved)).toBe(false)

    // 迁移后旧明文密码仍可用于登录（哈希校验），但不能当 token 用
    expect((await http('GET', '/api/status', { headers: { 'X-Token': 'legacyPlain456' } })).status).toBe(401)
    await login('legacyPlain456')
  })

  it('视频流拒绝 URL query 里的密码，凭 Session Cookie 通过认证', async () => {
    writePlaintextConfig('mySecret123')
    await ensureServer()

    const viaPasswordQuery = await http('GET', '/api/video-stream?name=x.mp4&token=mySecret123')
    expect(viaPasswordQuery.status).toBe(401)

    const { token } = await login('mySecret123')
    // 通过认证后找不到文件应回 404 而非 401
    const viaCookie = await http('GET', '/api/video-stream?name=missing.mp4', { headers: { Cookie: 'vmSession=' + token } })
    expect(viaCookie.status).toBe(404)
  })

  it('POST /api/config 带有效会话也只能改 6 个白名单键，拒绝改可执行文件路径/输出目录', async () => {
    writePlaintextConfig('mySecret123')
    await ensureServer()
    const { token } = await login('mySecret123')

    const res = await http('POST', '/api/config', {
      headers: { 'X-Token': token },
      body: {
        maxIntervalHours: 4, runInBackground: true,
        biliBrowserPath: 'C:/evil.exe', uploadEngine: 'cdp',
        outputFolder: 'D:/other-out', controlPassword: 'hacked'
      }
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })

    const saved = loadConfig()
    expect(saved.maxIntervalHours).toBe(4)
    expect(saved.runInBackground).toBe(true)
    expect(saved.biliBrowserPath).toBeUndefined()
    expect(saved.uploadEngine).toBeUndefined()
    expect(saved.outputFolder).toBe('D:/orig-out')
    expect(verifyPassword('mySecret123', saved.controlPassword)).toBe(true)
  })

  it('/api/video-stream 完整下发与 Range 206 全部到达（回归：req close 提前销毁读流导致手机播放断流）', async () => {
    const mergedDir = `${testEnv.dir}/merged`
    mkdirSync(mergedDir, { recursive: true })
    const payload = Buffer.alloc(300 * 1024)
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251
    writeFileSync(`${mergedDir}/demo.mp4`, payload)
    writeFileSync(getConfigPath(), JSON.stringify({ controlPassword: 'mySecret123', outputFolder: mergedDir }), 'utf-8')
    invalidateConfigCache()
    clearVideoFileCache()
    await ensureServer()
    const { token } = await login('mySecret123')

    const full = await http('GET', '/api/video-stream?name=demo.mp4', { headers: { 'X-Token': token } })
    expect(full.status).toBe(200)
    expect(full.headers.get('content-type')).toBe('video/mp4')
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    const body = Buffer.from(await full.arrayBuffer())
    expect(body.length).toBe(payload.length)
    expect(body.equals(payload)).toBe(true)

    const part = await http('GET', '/api/video-stream?name=demo.mp4', {
      headers: { 'X-Token': token, Range: 'bytes=1024-2047' }
    })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe(`bytes 1024-2047/${payload.length}`)
    const chunk = Buffer.from(await part.arrayBuffer())
    expect(chunk.length).toBe(1024)
    expect(chunk.equals(payload.subarray(1024, 2048))).toBe(true)
  })

  it('媒体票据：登录后换取资源绑定票据，原生 video 无 Cookie 也能拉流；未登录/错配资源/清会话后均拒绝', async () => {
    const mergedDir = `${testEnv.dir}/merged-ticket`
    mkdirSync(mergedDir, { recursive: true })
    const payload = Buffer.alloc(64 * 1024, 7)
    writeFileSync(`${mergedDir}/ticket.mp4`, payload)
    writeFileSync(getConfigPath(), JSON.stringify({ controlPassword: 'mySecret123', outputFolder: mergedDir }), 'utf-8')
    invalidateConfigCache()
    clearVideoFileCache()
    await ensureServer()
    const { token } = await login('mySecret123')

    // 未登录不能换票；只允许媒体资源
    expect((await http('POST', '/api/media-ticket', { body: { resource: '/api/video-stream?name=ticket.mp4' } })).status).toBe(401)
    expect((await http('POST', '/api/media-ticket', { headers: { 'X-Token': token }, body: { resource: '/api/status' } })).status).toBe(400)

    const tkRes = await http('POST', '/api/media-ticket', {
      headers: { 'X-Token': token },
      body: { resource: '/api/video-stream?name=ticket.mp4' }
    })
    expect(tkRes.status).toBe(200)
    const { ticket, ttlMs } = await tkRes.json() as { ticket: string; ttlMs: number }
    expect(ticket).toMatch(/^[0-9a-f]{48}$/)
    expect(ttlMs).toBeGreaterThan(0)

    // 不带 Cookie、不带 X-Token，仅凭 mt 票据即可拉流（部分手机浏览器原生 video 的真实场景）
    const viaTicket = await http('GET', `/api/video-stream?name=ticket.mp4&mt=${ticket}`)
    expect(viaTicket.status).toBe(200)
    const body = Buffer.from(await viaTicket.arrayBuffer())
    expect(body.length).toBe(payload.length)
    expect(body.equals(payload)).toBe(true)

    // 票据与资源绑定：换文件名不能复用
    expect((await http('GET', `/api/video-stream?name=other.mp4&mt=${ticket}`)).status).toBe(401)

    // 密码变更/会话清空时票据同步失效
    clearControlSessions()
    expect((await http('GET', `/api/video-stream?name=ticket.mp4&mt=${ticket}`)).status).toBe(401)
  })

  it('移动端 HTML 不含内联拼接 key/name 的处理器与 URL token 存储', () => {
    const html = getMobileHtml()
    expect(html).not.toContain("onclick=\"doMergeByKey(")
    expect(html).not.toContain("onchange=\"toggleSelect(")
    expect(html).not.toContain("location.hash = 'token='")
    expect(html).not.toContain('&token=')
    expect(html).toContain('data-key=')
    expect(html).toContain('el.onclick = function')
  })

  it('移动端内嵌 script 可通过 JS 语法编译（模板字符串内代码防改坏）', () => {
    const html = getMobileHtml()
    const m = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(m).not.toBeNull()
    expect(() => new Function(m![1])).not.toThrow()
  })

  it('移动端结构与桌面端导航对齐：工作台/录播/已合并/设置，状态卡只在工作台内部，播放器含 playsinline', () => {
    const html = getMobileHtml()
    expect(html).toContain('id="mainNav"')
    expect(html).toContain('data-nav="groups"')
    expect(html).toContain('data-nav="recording"')
    expect(html).toContain('data-nav="upload"')
    expect(html).toContain('data-nav="settings"')
    expect(html).toContain('id="tabRecording"')
    expect(html).toContain('id="recSubTabs"')
    // 状态卡不再位于所有页面顶部：必须位于工作台容器内、录播容器之前
    const groupsAt = html.indexOf('id="tabGroups"')
    const statusAt = html.indexOf('id="statusCard"')
    const recordingAt = html.indexOf('id="tabRecording"')
    expect(groupsAt).toBeGreaterThan(-1)
    expect(statusAt).toBeGreaterThan(groupsAt)
    expect(recordingAt).toBeGreaterThan(statusAt)
    // 空闲文案「已合并 N 个文件待投稿」不再常驻渲染
    expect(html).not.toContain('个文件待投稿')
    // 手机浏览器需要 playsinline 才能内联播放；回放播放器改用自绘控制条（native controls 会暴露 mpegts FLV 的假时长）
    expect(html).toContain('id="videoPlayer" controls playsinline')
    expect(html).toContain('id="recPlayer" playsinline')
    expect(html).not.toContain('id="recPlayer" controls')
    // 分段回放控制条：自绘进度条 / 时间 / 播放按钮
    expect(html).toContain('id="recPlayerInfo"')
    expect(html).toContain('recPlayerCycleRate()')
    expect(html).toContain('id="recPlayerSeek"')
    expect(html).toContain('id="recPlayerTime"')
    expect(html).toContain('id="recPlayerPlayBtn"')
  })
})
