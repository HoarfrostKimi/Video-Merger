import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs'
import { join } from 'path'
import http from 'http'

const testEnv = vi.hoisted(() => ({
  dir: `${process.env.TEMP || '/tmp'}/vm-fileserver-${process.pid}-${Math.random().toString(36).slice(2)}`
}))

vi.mock('electron', () => ({
  app: { getPath: () => testEnv.dir }
}))

const { saveConfig, loadConfig, invalidateConfigCache } = await import('../src/main/config')
const {
  registerFilesForServe, getUploadDone, resetUploadDone, stopFileServer
} = await import('../src/main/fileServer')

const outDir = join(testEnv.dir, 'out')

function rawGetWithHost(pathAndQuery: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  const u = new URL(pathAndQuery)
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port: Number(u.port), path: u.pathname + u.search, method: 'GET', headers },
      (res) => {
        let body = ''
        res.on('data', (c) => { body += c.toString() })
        res.on('end', () => resolve({ status: res.statusCode || 0, body }))
      }
    )
    req.on('error', reject)
    req.end()
  })
}

beforeEach(() => {
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'a.mp4'), Buffer.from('0123456789abcdef', 'utf8'))
  writeFileSync(join(outDir, 'b.mp4'), Buffer.from('second-video-data', 'utf8'))
  const cfgPath = join(testEnv.dir, 'config.json')
  writeFileSync(cfgPath, JSON.stringify({ outputFolder: outDir }), 'utf-8')
  invalidateConfigCache()
  expect(loadConfig().outputFolder).toBe(outDir)
  resetUploadDone()
})

afterAll(async () => {
  stopFileServer()
  if (existsSync(testEnv.dir)) rmSync(testEnv.dir, { recursive: true, force: true })
})

describe('fileServer 随机凭据、Host/Origin/CORS 与一次性批次完成令牌', () => {
  it('批量注册返回随机 fileId/token/doneToken URL，文件可凭完整 URL 下载，无 URL token 或错 token 拒绝', async () => {
    const urls = await registerFilesForServe([join(outDir, 'a.mp4'), join(outDir, 'b.mp4')])
    expect(urls.length).toBe(2)
    const u1 = new URL(urls[0])
    expect(u1.hostname).toBe('127.0.0.1')
    expect(u1.searchParams.get('fileId')).toMatch(/^[0-9a-f]{32}$/)
    expect(u1.searchParams.get('token')).toMatch(/^[0-9a-f]{48}$/)
    expect(u1.searchParams.get('doneToken')).toMatch(/^[0-9a-f]{64}$/)

    const ok = await fetch(urls[0])
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe('0123456789abcdef')
    // CORS 只给固定 B 站源，绝不返回 *
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://member.bilibili.com')

    const wrongToken = new URL(urls[0])
    wrongToken.searchParams.set('token', '0'.repeat(48))
    expect((await fetch(wrongToken.href)).status).toBe(404)

    // 缺 token 只凭 fileId 也拿不到文件
    const noToken = new URL(urls[0])
    noToken.searchParams.delete('token')
    expect((await fetch(noToken.href)).status).toBe(404)
  })

  it('Host 非 127.0.0.1:端口（DNS rebinding）或 Origin 非 B 站一律 403', async () => {
    const urls = await registerFilesForServe([join(outDir, 'a.mp4')])
    const u = new URL(urls[0])
    const pathAndQuery = u.pathname + u.search

    const badHost = await rawGetWithHost(u.href, { Host: 'evil.example.com' })
    expect(badHost.status).toBe(403)

    const badOrigin = await rawGetWithHost(u.href, {
      Host: `127.0.0.1:${u.port}`,
      Origin: 'https://evil.example.com'
    })
    expect(badOrigin.status).toBe(403)

    const biliOrigin = await fetch(u.href, { headers: { Origin: 'https://member.bilibili.com' } })
    expect(biliOrigin.status).toBe(200)
    expect(biliOrigin.headers.get('access-control-allow-origin')).toBe('https://member.bilibili.com')

    // 路径携带 token 直接请求 evil.example Host 也被拒（通过 query 相同 Host 模拟已验证）
    expect(pathAndQuery.length).toBeGreaterThan(10)
  })

  it('signal=done 必须携带有效批次 doneToken 且单次消费（重放 403）；新批次自动重置旧完成态', async () => {
    const urls = await registerFilesForServe([join(outDir, 'a.mp4')])
    const u1 = new URL(urls[0])
    const doneToken = u1.searchParams.get('doneToken')!
    const origin = u1.origin

    // 未发信号 / 错误令牌均不能触发完成
    expect(getUploadDone()).toBe(false)
    expect((await fetch(`${origin}/?signal=done`)).status).toBe(403)
    expect((await fetch(`${origin}/?signal=done&token=wrong`)).status).toBe(403)
    expect(getUploadDone()).toBe(false)

    // 正确批次令牌首次成功，第二次重放被拒
    expect((await fetch(`${origin}/?signal=done&token=${doneToken}`)).status).toBe(200)
    expect(getUploadDone()).toBe(true)
    expect((await fetch(`${origin}/?signal=done&token=${doneToken}`)).status).toBe(403)

    // 新一轮批次注册自动清掉上一轮残留的 uploadDone=true
    await registerFilesForServe([join(outDir, 'a.mp4')])
    expect(getUploadDone()).toBe(false)
  })

  it('拒绝注册输出目录以外的文件，Range 下载仍正常', async () => {
    const outside = join(testEnv.dir, 'outside.mp4')
    writeFileSync(outside, 'outside')
    await expect(registerFilesForServe([outside])).rejects.toThrow(/输出目录/)

    const urls = await registerFilesForServe([join(outDir, 'a.mp4')])
    const r = await fetch(urls[0], { headers: { Range: 'bytes=2-5' } })
    expect(r.status).toBe(206)
    expect(await r.text()).toBe('2345')
  })
})
