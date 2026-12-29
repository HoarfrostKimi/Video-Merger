// scripts/lib/mcpCore.mjs - 项目维护 MCP 工具核心（纯逻辑与只读操作，与 stdio 传输解耦便于测试）
// 安全原则：不提供任何写 B站 页面、点击投稿、修改配置或执行任意命令的工具；所有文件访问走白名单。
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const DOC_ALLOWLIST = {
  agents: 'AGENTS.md',
  onboarding: 'docs/AI-ONBOARDING.md',
  codemap: 'CODEMAP.md',
  changelog: 'CHANGELOG.md',
  readme: 'README.md',
}

export const TOOL_DEFINITIONS = [
  {
    name: 'query_codemap',
    description: '按关键词查询本项目的代码地图（文件职责与导出函数），快速定位要改哪个文件。不传 keyword 返回目录索引与概况。',
    inputSchema: { type: 'object', properties: { keyword: { type: 'string', description: '函数名或中文职责关键词，如 parseTitle、封面、控制面板' } }, required: [] },
  },
  {
    name: 'run_targeted_tests',
    description: '运行指定的 Vitest 测试文件（仅限 tests/ 目录下的 .test.ts/.test.tsx），返回退出码与关键结果输出。',
    inputSchema: {
      type: 'object',
      properties: {
        files: { type: 'array', items: { type: 'string' }, description: '测试相对路径列表，例如 ["tests/namingAndConfig.test.ts"]，最多 10 个' },
        timeoutSeconds: { type: 'number', description: '超时秒数（默认 60，上限 180）' },
      },
      required: ['files'],
    },
  },
  {
    name: 'read_project_docs',
    description: '读取项目的权威文档（agents / onboarding / codemap / changelog / readme），不开放任意路径读取。',
    inputSchema: {
      type: 'object',
      properties: { doc: { type: 'string', enum: Object.keys(DOC_ALLOWLIST) }, maxChars: { type: 'number', description: '最多返回字符数（默认 30000）' } },
      required: ['doc'],
    },
  },
  {
    name: 'read_cdp_logs',
    description: '读取本机 App 最近的 CDP 投稿日志尾部与失败截图列表；withLatestImage=true 时附带最新一张截图供视觉分析。',
    inputSchema: {
      type: 'object',
      properties: {
        maxChars: { type: 'number', description: '日志尾部最多字符数（默认 10000）' },
        withLatestImage: { type: 'boolean', description: '是否附带最新失败截图图片内容（默认 false）' },
      },
      required: [],
    },
  },
  {
    name: 'inspect_bili_page_dom',
    description: '只读连接本机调试端口上的 Chrome/Edge（默认 9333），读取页面真实 DOM 结构与视口信息（绝不点击、绝不改文件、绝不导航）。用于排查 B站 改版导致的选择器失配。',
    inputSchema: {
      type: 'object',
      properties: {
        port: { type: 'number', description: '远程调试端口（默认 9333，整数 1024-65535）' },
        selector: { type: 'string', description: 'CSS 选择器（默认匹配封面面板、可见范围与上传区）' },
        maxHtmlChars: { type: 'number', description: '单个元素 outerHTML 最大字符数（默认 4000，上限 20000）' },
      },
      required: [],
    },
  },
]

export function getUserDataDir() {
  return process.env.VM_USER_DATA_DIR || join(process.env.APPDATA || process.env.HOME || '', 'video-merger')
}

function textResult(text, isError = false, extraContent = []) {
  return { content: [{ type: 'text', text }, ...extraContent], ...(isError ? { isError: true } : {}) }
}

export function validateTestFiles(rootDir, files) {
  if (!Array.isArray(files) || !files.length || files.length > 10) {
    throw new Error('files 必须是 1~10 个测试路径的数组')
  }
  const base = resolve(rootDir, 'tests')
  return files.map((f) => {
    if (typeof f !== 'string' || !/\.test\.(ts|tsx)$/.test(f)) throw new Error(`只允许运行 .test.ts / .test.tsx 测试文件: ${String(f)}`)
    const abs = resolve(rootDir, f)
    const rel = relative(base, abs).replace(/\\/g, '/')
    if (!rel || rel.startsWith('..') || rel.includes('/../')) throw new Error(`测试文件必须位于 tests/ 目录内: ${f}`)
    if (!existsSync(abs)) throw new Error(`测试文件不存在: ${f}`)
    return relative(rootDir, abs).replace(/\\/g, '/')
  })
}

async function toolQueryCodemap(args) {
  const p = join(ROOT, 'CODEMAP.md')
  if (!existsSync(p)) return textResult('未找到 CODEMAP.md，请先在项目根目录运行 npm run map。', true)
  const raw = readFileSync(p, 'utf-8')
  const kw = String(args?.keyword || '').trim().toLowerCase()
  if (!kw) {
    const headings = raw.split(/\r?\n/).filter((l) => l.startsWith('## ')).map((l) => '- ' + l.slice(3))
    return textResult(`代码地图概况（${raw.length} 字符）。请传入 keyword（函数名或中文职责关键词）查询具体文件与导出。\n分区：\n` + headings.join('\n'))
  }
  // 每个文件条目由「- `path`...」行和可选「导出:」行组成
  const chunks = raw.split(/\n(?=- `)/)
  const hits = chunks.filter((c) => c.toLowerCase().includes(kw)).slice(0, 60)
  return textResult(hits.length ? `匹配「${args.keyword}」的条目（最多显示 60 条）：\n\n` + hits.map((h) => h.replace(/\n\n## [\s\S]*$/, '').trim()).join('\n\n') : `没有找到匹配「${args.keyword}」的条目。`)
}

async function toolRunTests(args) {
  const validated = validateTestFiles(ROOT, args?.files)
  const timeoutSec = Math.min(180, Math.max(10, Number(args?.timeoutSeconds) || 60))
  const r = spawnSync(process.execPath, ['scripts/run-vitest.mjs', 'run', ...validated], {
    cwd: ROOT,
    encoding: 'utf-8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: timeoutSec * 1000,
    windowsHide: true,
  })
  const out = ((r.stdout || '') + '\n' + (r.stderr || '')).trim()
  const tail = out.length > 8000 ? out.slice(-8000) : out
  return textResult(`退出码: ${r.status ?? 'null'}（测试文件: ${validated.join(', ')}）\n\n${tail}`, r.status !== 0)
}

async function toolReadDocs(args) {
  const key = String(args?.doc || '')
  const rel = DOC_ALLOWLIST[key]
  if (!rel) return textResult(`不支持的文档名: ${key}（可选 ${Object.keys(DOC_ALLOWLIST).join(', ')}）`, true)
  const maxChars = Math.min(80000, Math.max(1000, Number(args?.maxChars) || 30000))
  const full = readFileSync(join(ROOT, rel), 'utf-8')
  const text = full.length > maxChars ? full.slice(0, maxChars) + `\n\n...[已截断，全文共 ${full.length} 字符，可调大 maxChars 分段读取]` : full
  return textResult(text)
}

async function toolReadCdpLogs(args) {
  const ud = getUserDataDir()
  const logPath = join(ud, 'bili-cdp.log')
  const maxChars = Math.min(40000, Math.max(500, Number(args?.maxChars) || 10000))
  let text = `userData 目录: ${ud}\n\n`
  if (existsSync(logPath)) {
    const full = readFileSync(logPath, 'utf-8')
    text += full.length > maxChars ? '...[早期已截断]...\n' + full.slice(-maxChars) : full
  } else {
    text += '（暂无 bili-cdp.log）'
  }
  const shotDir = join(ud, 'bili-cdp-logs')
  const shots = existsSync(shotDir)
    ? readdirSync(shotDir).filter((n) => /\.(jpe?g|png)$/i.test(n))
      .map((n) => ({ n, mtime: statSync(join(shotDir, n)).mtimeMs, size: statSync(join(shotDir, n)).size, p: join(shotDir, n) }))
      .sort((a, b) => b.mtime - a.mtime)
    : []
  text += `\n\n最近失败截图（${Math.min(5, shots.length)}/${shots.length}）：\n` + shots.slice(0, 5).map((s) => `- ${s.n}（${(s.size / 1024).toFixed(0)} KB，${new Date(s.mtime).toISOString()}）`).join('\n')

  const extra = []
  if (args?.withLatestImage && shots.length && shots[0].size < 4 * 1024 * 1024) {
    const mime = shots[0].n.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg'
    extra.push({ type: 'image', data: readFileSync(shots[0].p).toString('base64'), mimeType: mime })
    text += `\n\n已附带最新一张截图（${shots[0].n}）。`
  }
  return textResult(text, false, extra)
}

/** 只读查询 Chrome DevTools：只发 Runtime.evaluate 读取 DOM，不调用任何输入/导航接口 */
export async function inspectBiliDom({ port = 9333, selector = '[class*="cover-editor"], .check-radio-v2-container, .cover-upload', maxHtmlChars = 4000 } = {}) {
  const p = Number(port)
  if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error(`调试端口不合法（需 1024-65535 整数）: ${port}`)
  const limit = Math.min(20000, Math.max(200, Number(maxHtmlChars) || 4000))
  const sel = typeof selector === 'string' && selector.trim() ? selector.slice(0, 300) : '.check-radio-v2-container'

  const httpRes = await fetch(`http://127.0.0.1:${p}/json/list`, { signal: AbortSignal.timeout(5000) })
  if (!httpRes.ok) throw new Error(`读取调试目标列表失败: HTTP ${httpRes.status}（端口 ${p} 上是否有开启远程调试的 Chrome？）`)
  const targets = await httpRes.json()
  const pages = (targets || []).filter((t) => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string')
  const target = pages.find((t) => (t.url || '').includes('member.bilibili.com')) || pages[0]
  if (!target) throw new Error(`端口 ${p} 上没有可用的 page 标签页`)

  const WebSocket = require('ws')
  const ws = new WebSocket(target.webSocketDebuggerUrl, { maxPayload: 20 * 1024 * 1024 })
  let msgId = 0
  const pending = new Map()
  ws.on('message', (raw) => {
    try {
      const m = JSON.parse(String(raw))
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m)
        pending.delete(m.id)
      }
    } catch { /* ignore */ }
  })
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++msgId
    pending.set(id, res)
    ws.send(JSON.stringify({ id, method, params }), (err) => { if (err) rej(err) })
  })

  const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('读取页面 DOM 超时（10s）')), 10000))
  try {
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('连接 Chrome 调试 WebSocket 超时')), 6000)
      ws.once('open', () => { clearTimeout(t); res() })
      ws.once('error', (e) => { clearTimeout(t); rej(e) })
    })
    const expr = `(() => {
      var sel = ${JSON.stringify(sel)};
      var maxLen = ${limit};
      function clean(html) {
        return String(html || '')
          .replace(/src="blob:[^"]*"/g, 'src="[blob]"')
          .replace(/src="data:image\\/[^"]{80,}"/g, 'src="[data-image]"');
      }
      var out = { url: location.origin + location.pathname, title: document.title, viewport: { w: window.innerWidth, h: window.innerHeight }, matchedCount: 0, elements: [], bodyTextSnippet: (document.body && document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 400) };
      var list;
      try { list = document.querySelectorAll(sel); } catch (e) { return { error: 'CSS 选择器无效: ' + e.message }; }
      out.matchedCount = list.length;
      for (var i = 0; i < list.length && out.elements.length < 12; i++) {
        var el = list[i];
        var r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        out.elements.push({
          tag: el.tagName,
          id: el.id || '',
          className: String(el.className || '').slice(0, 140),
          text: String(el.textContent || '').replace(/\\s+/g, ' ').slice(0, 160),
          rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
          html: clean(el.outerHTML).slice(0, maxLen)
        });
      }
      return out;
    })()`
    const res = await Promise.race([send('Runtime.evaluate', { expression: expr, returnByValue: true }), timeout])
    if (res.error) return textResult('CDP 执行异常: ' + JSON.stringify(res.error), true)
    const val = res.result?.result?.value
    return textResult(JSON.stringify(val, null, 2))
  } finally {
    try { ws.terminate() } catch { /* ignore */ }
  }
}

export async function callTool(name, args) {
  switch (name) {
    case 'query_codemap': return toolQueryCodemap(args)
    case 'run_targeted_tests': return toolRunTests(args)
    case 'read_project_docs': return toolReadDocs(args)
    case 'read_cdp_logs': return toolReadCdpLogs(args)
    case 'inspect_bili_page_dom':
      try { return await inspectBiliDom(args || {}) } catch (e) { return textResult(`读取页面 DOM 失败: ${e?.message || e}`, true) }
    default: return textResult(`未知工具: ${name}`, true)
  }
}

/** 处理一条 MCP JSON-RPC 消息；通知类返回 null（不发送响应） */
export async function handleRpcMessage(msg) {
  if (!msg || msg.jsonrpc !== '2.0') {
    return msg && msg.id !== undefined ? { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } } : null
  }
  const method = msg.method
  const hasId = msg.id !== undefined && msg.id !== null
  const reply = (result) => (hasId ? { jsonrpc: '2.0', id: msg.id, result } : null)
  const error = (code, message) => (hasId ? { jsonrpc: '2.0', id: msg.id, error: { code, message } } : null)

  try {
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'video-merger-ai-maintainer', version: '1.0.0' },
        })
      case 'ping':
        return reply({})
      case 'tools/list':
        return reply({ tools: TOOL_DEFINITIONS })
      case 'tools/call': {
        const name = msg.params?.name
        if (typeof name !== 'string' || !TOOL_DEFINITIONS.some((t) => t.name === name)) return error(-32602, `未知工具: ${String(name)}`)
        try {
          return reply(await callTool(name, msg.params?.arguments || {}))
        } catch (e) {
          return reply(textResult(`工具执行异常: ${e?.message || e}`, true))
        }
      }
      default:
        // 所有 notifications/*（无 id）不回复；带 id 的未知方法回 -32601
        return method && String(method).startsWith('notifications/') ? null : error(-32601, `Method not found: ${String(method)}`)
    }
  } catch (e) {
    return error(-32603, String(e?.message || e))
  }
}
