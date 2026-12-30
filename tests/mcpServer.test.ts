import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { createRequire } from 'node:module'
// @ts-expect-error 纯 JS 模块测试
import { handleRpcMessage, TOOL_DEFINITIONS, validateTestFiles } from '../scripts/lib/mcpCore.mjs'

const require = createRequire(import.meta.url)
const WebSocket = require('ws')
const root = process.cwd()
const tempDirs: string[] = []

afterEach(() => {
  for (const d of tempDirs) {
    try { if (existsSync(d)) rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  tempDirs.length = 0
  delete process.env.VM_USER_DATA_DIR
})

describe('MCP 协议核心（JSON-RPC 2.0）', () => {
  it('initialize 返回 capabilities 与 serverInfo；通知返回 null；ping/tools/list 正常', async () => {
    const init = await handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
    expect(init.result.serverInfo.name).toBe('video-merger-ai-maintainer')
    expect(init.result.capabilities.tools).toBeDefined()

    expect(await handleRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull()
    expect(await handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 2, result: {} })
    const list = await handleRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    expect(list.result.tools.length).toBe(5)
    expect(list.result.tools.map((t: any) => t.name)).toContain('inspect_bili_page_dom')
    expect(list.result.tools.map((t: any) => t.name)).toContain('run_targeted_tests')
  })

  it('query_codemap 与 read_project_docs 返回真实文档内容；read_project_docs 拒绝白名单外名称', async () => {
    const r = await handleRpcMessage({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'query_codemap', arguments: { keyword: 'parseTitle' } } })
    expect(r.result.content[0].text).toContain('uploader.ts')

    const docs = await handleRpcMessage({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'read_project_docs', arguments: { doc: 'onboarding', maxChars: 2000 } } })
    expect(docs.result.content[0].text).toContain('AI-ONBOARDING')

    const bad = await handleRpcMessage({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'read_project_docs', arguments: { doc: '../../etc/passwd' } } })
    expect(bad.result.isError).toBe(true)
    const unknownTool = await handleRpcMessage({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'rm_rf' } })
    expect(unknownTool.error.code).toBe(-32602)
  })

  it('run_targeted_tests 拒绝越界/非测试文件，真实跑一个合法小测试文件并返回 passed', async () => {
    expect(() => validateTestFiles(root, ['../scripts/release.mjs'])).toThrow()
    expect(() => validateTestFiles(root, ['scripts/release.mjs'])).toThrow()
    expect(() => validateTestFiles(root, [])).toThrow()

    const r = await handleRpcMessage({
      jsonrpc: '2.0', id: 20, method: 'tools/call',
      params: { name: 'run_targeted_tests', arguments: { files: ['tests/namingAndConfig.test.ts'], timeoutSeconds: 60 } },
    })
    expect(r.result.isError, r.result.content[0].text.slice(-1500)).toBeUndefined()
    expect(r.result.content[0].text).toContain('退出码: 0')
  }, 20000)

  it('read_cdp_logs 读取指定 userData 目录并可在有图时附带图片内容', async () => {
    const ud = mkdtempSync(join(process.cwd(), 'node_modules/.cache/mcp-ud-'))
    tempDirs.push(ud)
    const shotDir = join(ud, 'bili-cdp-logs')
    require('fs').mkdirSync(shotDir)
    writeFileSync(join(ud, 'bili-cdp.log'), 'EARLY\nLATEST-LOG-LINE 封面完成\n')
    writeFileSync(join(shotDir, 'fail-1.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    process.env.VM_USER_DATA_DIR = ud

    const r = await handleRpcMessage({ jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'read_cdp_logs', arguments: { withLatestImage: true } } })
    expect(r.result.content[0].text).toContain('LATEST-LOG-LINE')
    expect(r.result.content[1].type).toBe('image')
    expect(r.result.content[1].data.length).toBeGreaterThan(0)
  })

  it('inspect_bili_page_dom 参数校验拒绝非法端口；本地模拟 CDP 服务测试真实 WebSocket 读取且只发 Runtime.evaluate', async () => {
    const badPort = await handleRpcMessage({ jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'inspect_bili_page_dom', arguments: { port: 80 } } })
    expect(badPort.result.isError).toBe(true)

    // 用 ws 搭一个内存 CDP 服务器验证完整握手与只读约束
    const httpSrv = createHttpServer()
    await new Promise<void>((res) => httpSrv.listen(0, '127.0.0.1', () => res()))
    const addr = httpSrv.address() as any
    const port = addr.port
    const wsSrv = new WebSocket.Server({ server: httpSrv, path: '/devtools/page/mock' })
    const methodsSeen: string[] = []
    wsSrv.on('connection', (sock: any) => {
      sock.on('message', (raw: any) => {
        const m = JSON.parse(String(raw))
        methodsSeen.push(m.method)
        if (m.method === 'Runtime.evaluate') {
          sock.send(JSON.stringify({
            id: m.id,
            result: { result: { value: { url: 'https://member.bilibili.com/platform/upload/video/frame', title: 'mock', viewport: { w: 1443, h: 874 }, matchedCount: 2, elements: [{ tag: 'DIV', className: 'editor_16_9' }], bodyTextSnippet: '封面制作' } } },
          }))
        }
      })
    })
    httpSrv.removeAllListeners('request')
    httpSrv.on('request', (_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify([{ id: '1', type: 'page', title: 'mock', url: 'https://member.bilibili.com/platform/upload/video/frame', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/mock` }]))
    })

    try {
      const r = await handleRpcMessage({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'inspect_bili_page_dom', arguments: { port, selector: '.editor_16_9' } } })
      expect(r.result.isError, r.result.content[0].text).toBeUndefined()
      const val = JSON.parse(r.result.content[0].text)
      expect(val.matchedCount).toBe(2)
      expect(val.elements[0].className).toBe('editor_16_9')
      expect(methodsSeen).toEqual(['Runtime.evaluate']) // 证明只发只读 Runtime.evaluate，不发任何输入/导航指令
    } finally {
      for (const c of wsSrv.clients) c.terminate()
      wsSrv.close()
      await new Promise((res) => httpSrv.close(res))
    }
  })
})

describe('MCP stdio 子进程真实通信', () => {
  it('子进程启动后可完成 initialize 握手与 tools/list，notifications 不产生响应行', async () => {
    const child = spawn(process.execPath, ['scripts/mcp-server.mjs'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] })
    const lines: string[] = []
    let buf = ''
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8')
      const parts = buf.split('\n')
      buf = parts.pop() || ''
      for (const p of parts) if (p.trim()) lines.push(p.trim())
    })
    const waitFor = async (predicate: () => boolean, ms = 5000) => {
      const start = Date.now()
      while (!predicate() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 30))
      if (!predicate()) throw new Error('等待 MCP 子进程响应超时，已收到行: ' + lines.join(' | '))
    }

    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
      await waitFor(() => lines.length >= 1)
      const init = JSON.parse(lines[0])
      expect(init.id).toBe(1)
      expect(init.result.serverInfo.name).toBe('video-merger-ai-maintainer')

      // 通知 + ping：最终只多 1 行响应（ping）
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
      await waitFor(() => lines.length >= 2)
      await new Promise((r) => setTimeout(r, 100))
      expect(lines.length).toBe(2)
      expect(JSON.parse(lines[1]).id).toBe(2)
      expect(JSON.parse(lines[1]).result.tools.length).toBe(TOOL_DEFINITIONS.length)
    } finally {
      child.kill('SIGKILL')
    }
  })
})
