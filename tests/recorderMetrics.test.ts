import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fetchRecorderMetrics,
  formatRecorderMetricsSection,
  pickRecorderMetrics,
  RECORDER_METRICS_HEADING,
} from '../src/main/recorderMetrics'

let dir = ''

interface TestMetricsServer {
  port: number
  requests: Array<{ url: string; auth: string | undefined }>
  close: () => Promise<void>
}

async function startMetricsServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<TestMetricsServer> {
  const requests: TestMetricsServer['requests'] = []
  const server = createServer((req, res) => {
    requests.push({ url: req.url || '', auth: req.headers.authorization })
    handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        try { server.closeAllConnections() } catch { /* ignore */ }
        server.close(() => resolve())
      }),
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(data.length) })
  res.end(data)
}

function writeDaemon(userDataDir: string, payload: Record<string, unknown>): void {
  mkdirSync(join(userDataDir, 'recorder'), { recursive: true })
  writeFileSync(join(userDataDir, 'recorder', 'daemon.json'), JSON.stringify(payload), 'utf-8')
}

const FULL_METRICS = {
  ok: true,
  engine: 'video-merger-recorder',
  version: '1.0.0',
  pid: 4321,
  uptimeMs: 125100,
  rssMB: 85.34,
  heapUsedMB: 42.16,
  eventLoopDelayP99Ms: 12.34,
  rooms: 8,
  recording: 2,
  backoffRooms: 1,
  historyRevision: 12,
  historyEpoch: 'mg1x2y3-a1b2c3:0',
}

const openServers: TestMetricsServer[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vm-recorder-metrics-'))
})

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()
    if (s) await s.close()
  }
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
})

describe('fetchRecorderMetrics 读取引擎 /metrics', () => {
  it('按 daemon.json 的 port/token 请求 /metrics，带 Authorization 头，并只保留白名单标量字段', async () => {
    const srv = await startMetricsServer((_req, res) => {
      sendJson(res, 200, {
        ...FULL_METRICS,
        token: 'leak-token-value',
        secret: 'leak-secret',
        nested: { deep: { a: 1 } },
        roomsDetail: [{ id: 'r1' }],
        unexpectedField: 'should-be-dropped',
        engine: 'video-merger-recorder',
      })
    })
    openServers.push(srv)
    writeDaemon(dir, { port: srv.port, token: 'tok-abc-123', pid: 4321, version: '1.0.0', startedAt: 1700000000000 })

    const snapshot = await fetchRecorderMetrics(dir)
    expect(snapshot).toEqual(FULL_METRICS)
    expect(srv.requests).toHaveLength(1)
    expect(srv.requests[0].url).toBe('/metrics')
    expect(srv.requests[0].auth).toBe('tok-abc-123')
    // 未列入白名单的字段不得透传
    expect(Object.keys(snapshot || {}).sort()).toEqual(Object.keys(FULL_METRICS).sort())
    const serialized = JSON.stringify(snapshot)
    expect(serialized).not.toContain('leak-token-value')
    expect(serialized).not.toContain('leak-secret')
    expect(serialized).not.toContain('should-be-dropped')
  })

  it('非 200（如 401 未授权 / 500）返回 null', async () => {
    const srv = await startMetricsServer((_req, res) => {
      sendJson(res, 401, { message: 'Unauthorized' })
    })
    openServers.push(srv)
    writeDaemon(dir, { port: srv.port, token: 'wrong-token' })

    await expect(fetchRecorderMetrics(dir)).resolves.toBeNull()
    expect(srv.requests[0].auth).toBe('wrong-token')
  })

  it('200 但不是对象（数组 / 无可识别字段 / 非 JSON）时返回 null 且不抛', async () => {
    let mode: 'array' | 'unknown' | 'bad-json' = 'array'
    const srv = await startMetricsServer((_req, res) => {
      if (mode === 'array') return sendJson(res, 200, [1, 2, 3])
      if (mode === 'unknown') return sendJson(res, 200, { foo: 'bar', token: 'leak' })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('not-json{{{')
    })
    openServers.push(srv)
    writeDaemon(dir, { port: srv.port, token: 'tok-1' })

    mode = 'array'
    await expect(fetchRecorderMetrics(dir)).resolves.toBeNull()
    mode = 'unknown'
    await expect(fetchRecorderMetrics(dir)).resolves.toBeNull()
    mode = 'bad-json'
    await expect(fetchRecorderMetrics(dir)).resolves.toBeNull()
  })

  it('引擎迟迟不响应时按超时中止并返回 null', async () => {
    // 故意不调用 res.end：模拟引擎卡死
    const srv = await startMetricsServer(() => { /* hang */ })
    openServers.push(srv)
    writeDaemon(dir, { port: srv.port, token: 'tok-hang' })

    const started = Date.now()
    const snapshot = await fetchRecorderMetrics(dir, { timeoutMs: 150 })
    const elapsed = Date.now() - started
    expect(snapshot).toBeNull()
    expect(elapsed).toBeLessThan(3000)
    expect(srv.requests).toHaveLength(1)
  })

  it('daemon.json 缺失 / 损坏 / 端口或 token 无效时直接返回 null，不发请求', async () => {
    await expect(fetchRecorderMetrics(dir)).resolves.toBeNull()

    mkdirSync(join(dir, 'recorder'), { recursive: true })
    writeFileSync(join(dir, 'recorder', 'daemon.json'), '{ broken json', 'utf-8')
    await expect(fetchRecorderMetrics(dir)).resolves.toBeNull()

    writeDaemon(dir, { port: 0, token: 'tok' })
    await expect(fetchRecorderMetrics(dir)).resolves.toBeNull()
    writeDaemon(dir, { port: 70000, token: 'tok' })
    await expect(fetchRecorderMetrics(dir)).resolves.toBeNull()
    writeDaemon(dir, { port: 12345, token: '' })
    await expect(fetchRecorderMetrics(dir)).resolves.toBeNull()
    writeDaemon(dir, { port: 'abc', token: 'tok' })
    await expect(fetchRecorderMetrics(dir)).resolves.toBeNull()
  })

  it('端口无人监听（连接失败）时返回 null', async () => {
    const srv = await startMetricsServer((_req, res) => sendJson(res, 200, FULL_METRICS))
    const deadPort = srv.port
    await srv.close()
    writeDaemon(dir, { port: deadPort, token: 'tok' })

    await expect(fetchRecorderMetrics(dir)).resolves.toBeNull()
  })
})

describe('pickRecorderMetrics 白名单裁剪', () => {
  it('仅接受标量；布尔/数值/字符串之外的类型被丢弃，非法数值被丢弃', () => {
    expect(pickRecorderMetrics(null)).toBeNull()
    expect(pickRecorderMetrics('text')).toBeNull()
    expect(pickRecorderMetrics({ ok: 'yes', rooms: '3', engine: '  ', pid: Number.NaN, rssMB: Infinity })).toBeNull()
    expect(pickRecorderMetrics({
      ok: false,
      engine: 'video-merger-recorder',
      rooms: 5,
      recording: '2',
      heapUsedMB: Number.NaN,
      historyEpoch: 'mg1x2y3-a1b2c3:0',
      extra: { nested: true },
    })).toEqual({ ok: false, engine: 'video-merger-recorder', rooms: 5, historyEpoch: 'mg1x2y3-a1b2c3:0' })
  })

  it('historyEpoch 按字符串保留（引擎实际返回 `${epochBase}:${generation}`），数字形态被丢弃', () => {
    expect(pickRecorderMetrics({ rooms: 1, historyEpoch: 3 })).toEqual({ rooms: 1 })
    expect(pickRecorderMetrics({ rooms: 1, historyEpoch: '  ' })).toEqual({ rooms: 1 })
    expect(pickRecorderMetrics({ historyEpoch: 'mg1x2y3-a1b2c3:0' })).toEqual({ historyEpoch: 'mg1x2y3-a1b2c3:0' })
    // 控制字符清理 + 限长 80 字符
    const dirty = pickRecorderMetrics({ historyEpoch: `abc\n## 注入\r\n${'z'.repeat(200)}` })
    expect(dirty?.historyEpoch).not.toMatch(/[\r\n]/)
    expect(dirty?.historyEpoch?.startsWith('abc ## 注入')).toBe(true)
    expect(dirty?.historyEpoch?.length).toBeLessThanOrEqual(80)
  })
})

describe('formatRecorderMetricsSection 生成报告小节', () => {
  it('完整指标：输出同级标题与可读数值（内存 MB 保留 1 位、p99、房间、历史版本、运行时长）', () => {
    const lines = formatRecorderMetricsSection(FULL_METRICS)
    expect(lines[0]).toBe(RECORDER_METRICS_HEADING)
    expect(lines[0]).toBe('## 录制引擎指标')
    // 结尾保留空行，便于直接拼进 Markdown 报告
    expect(lines[lines.length - 1]).toBe('')
    const text = lines.join('\n')
    expect(text).toContain('- 引擎：video-merger-recorder · v1.0.0 · pid 4321')
    expect(text).toContain('- 运行时长：2 分 5 秒（共 2.1 分钟）')
    expect(text).toContain('- 内存：RSS 85.3 MB / Heap 已用 42.2 MB')
    expect(text).toContain('- 事件循环延迟 p99：12.3 ms')
    expect(text).toContain('- 房间：共 8 个 · 录制中 2 个 · 退避中 1 个')
    expect(text).toContain('- 历史版本：revision 12 / epoch mg1x2y3-a1b2c3:0')
    expect(text).not.toContain('未运行或暂时无法连接')
  })

  it('历史版本：仅有 epoch 字符串时也能输出；revision 缺失或 epoch 缺失时不出现 undefined', () => {
    const epochOnly = formatRecorderMetricsSection({ ok: true, historyEpoch: 'mg1x2y3-a1b2c3:1' }).join('\n')
    expect(epochOnly).toContain('- 历史版本：epoch mg1x2y3-a1b2c3:1')
    expect(epochOnly).not.toContain('undefined')

    const revOnly = formatRecorderMetricsSection({ ok: true, historyRevision: 12 }).join('\n')
    expect(revOnly).toContain('- 历史版本：revision 12\n')
    expect(revOnly).not.toContain('epoch')
    expect(revOnly).not.toContain('undefined')

    // 数字形态的 historyEpoch 不再被渲染（与 pickRecorderMetrics 白名单保持一致）
    const legacyNumeric = formatRecorderMetricsSection({ ok: true, historyEpoch: 3 }).join('\n')
    expect(legacyNumeric).not.toContain('历史版本')
  })

  it('超过 1 小时的运行时长按「小时 分 秒」展示', () => {
    const text = formatRecorderMetricsSection({ ok: true, uptimeMs: 3725000 }).join('\n')
    expect(text).toContain('- 运行时长：1 小时 2 分 5 秒（共 62.1 分钟）')
  })

  it('metrics 为 null 时仍输出小节并注明未运行/无法连接', () => {
    const lines = formatRecorderMetricsSection(null)
    expect(lines[0]).toBe('## 录制引擎指标')
    const text = lines.join('\n')
    expect(text).toContain('- 录制引擎：未运行或暂时无法连接')
    expect(lines[lines.length - 1]).toBe('')
  })

  it('metrics 为 undefined（写盘路径未提供指标）时返回空数组，不产生该小节', () => {
    expect(formatRecorderMetricsSection(undefined)).toEqual([])
  })

  it('空对象或仅含未知字段时输出状态行，且未知字段（可能含敏感值）不会被带出', () => {
    expect(formatRecorderMetricsSection({}).join('\n')).toContain('未运行或暂时无法连接')
    const text = formatRecorderMetricsSection({ token: 'secret-token-xyz', cookie: 'SESSDATA=abc', random: 'payload' }).join('\n')
    expect(text).toContain('未运行或暂时无法连接')
    expect(text).not.toContain('secret-token-xyz')
    expect(text).not.toContain('SESSDATA')
    expect(text).not.toContain('payload')
  })

  it('部分指标缺失时只输出已有字段；ok=false 时标注引擎自报异常', () => {
    const text = formatRecorderMetricsSection({ ok: false, engine: 'video-merger-recorder', recording: 0 }).join('\n')
    expect(text).toContain('- 状态：引擎自报异常（ok=false）')
    expect(text).toContain('- 引擎：video-merger-recorder')
    expect(text).toContain('- 房间：录制中 0 个')
    expect(text).not.toContain('内存')
    expect(text).not.toContain('运行时长')
    expect(text).not.toContain('历史版本')
  })

  it('传入最近 24 小时趋势时追加摘要行：含样本数与峰值 RSS / 事件循环延迟 / 最高同时录制', () => {
    const text = formatRecorderMetricsSection(FULL_METRICS, {
      samples: 1440,
      peakRssMB: 123.456,
      peakHeapUsedMB: 60,
      peakEventLoopP99Ms: 45.67,
      maxRecording: 3,
      peakBackoffRooms: 2,
    }).join('\n')
    expect(text).toContain(
      '- 最近 24 小时（1440 个采样）：峰值 RSS 123.5 MB · 峰值事件循环延迟 45.7 ms · 最高同时录制 3 路'
    )
    // 趋势行位于实时指标之后、小节末尾空行之前
    expect(text.indexOf('最近 24 小时')).toBeGreaterThan(text.indexOf('- 引擎：'))
    expect(text).not.toContain('undefined')
    expect(text).not.toContain('null')
  })

  it('趋势字段缺失时跳过对应片段；引擎当前不可达（metrics=null）时仍保留状态行并附趋势行', () => {
    const partial = formatRecorderMetricsSection(FULL_METRICS, { samples: 5, peakRssMB: 100 }).join('\n')
    expect(partial).toContain('- 最近 24 小时（5 个采样）：峰值 RSS 100.0 MB\n')
    expect(partial).not.toContain('峰值事件循环延迟')
    expect(partial).not.toContain('最高同时录制')
    // 实时指标里的 p99 行仍保留（只缺趋势峰值片段）
    expect(partial).toContain('- 事件循环延迟 p99：12.3 ms')
    expect(partial).not.toContain('null')
    expect(partial).not.toContain('undefined')

    const offline = formatRecorderMetricsSection(null, { samples: 12, peakEventLoopP99Ms: 88.8, maxRecording: 4 }).join('\n')
    expect(offline).toContain('- 录制引擎：未运行或暂时无法连接')
    expect(offline).toContain('- 最近 24 小时（12 个采样）：峰值事件循环延迟 88.8 ms · 最高同时录制 4 路\n')
    expect(offline).not.toContain('undefined')

    // 全部峰值字段缺失时不输出空摘要行
    const noPeaks = formatRecorderMetricsSection(FULL_METRICS, { samples: 7 }).join('\n')
    expect(noPeaks).not.toContain('最近 24 小时')
  })

  it('无 trend、trend 为 null 或 samples=0 时不输出趋势行，与旧输出完全一致', () => {
    const base = formatRecorderMetricsSection(FULL_METRICS)
    expect(base.join('\n')).not.toContain('最近 24 小时')
    expect(formatRecorderMetricsSection(FULL_METRICS, null)).toEqual(base)
    expect(formatRecorderMetricsSection(FULL_METRICS, undefined)).toEqual(base)
    expect(formatRecorderMetricsSection(FULL_METRICS, { samples: 0, peakRssMB: 99, maxRecording: 3 })).toEqual(base)
    const zero = formatRecorderMetricsSection(null, { samples: 0, peakRssMB: 99 })
    expect(zero.join('\n')).not.toContain('最近 24 小时')
    expect(zero.join('\n')).toContain('- 录制引擎：未运行或暂时无法连接')
    // metrics 为 undefined（写盘路径）时即使传了 trend 也不产生小节
    expect(formatRecorderMetricsSection(undefined, { samples: 10, peakRssMB: 50 })).toEqual([])
  })

  it('字符串字段中的换行/控制字符被清理并限长，不破坏 Markdown 结构', () => {
    const text = formatRecorderMetricsSection({
      ok: true,
      engine: 'evil\n## 注入标题\r\n- 伪造行',
      version: 'x'.repeat(200),
    }).join('\n')
    expect(text).not.toContain('\r')
    expect(text.split('\n').filter((l) => l.startsWith('## '))).toEqual(['## 录制引擎指标'])
    expect(text).toContain(`- 引擎：evil ## 注入标题 - 伪造行 · v${'x'.repeat(80)}\n`)
  })
})
