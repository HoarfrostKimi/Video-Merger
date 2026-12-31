import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DiagnosticsStore, formatDateKey, redactDiagnosticText } from '../src/main/diagnosticsStore'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vm-diagnostics-store-'))
})

afterEach(() => {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
})

const META = {
  buildInfo: { version: '1.0.0', commit: 'abc12345', branch: 'master', electron: '33.4.11', chrome: '130.0.0.0', node: '20.18.0', platform: 'win32 x64' },
  runtime: { isMerging: false, activeMerges: 0, cdpUploadRunning: false },
}

describe('故障日志脱敏', () => {
  it('密码 / token / SESSDATA / Bearer 值被替换为 ***，普通文本保留', () => {
    const raw = '打开失败 controlPassword=hunter2 token:"tok-xyz" SESSDATA=abc123; path=D:\\抖音 Bearer eyJabc.def'
    const clean = redactDiagnosticText(raw)
    expect(clean).not.toContain('hunter2')
    expect(clean).not.toContain('tok-xyz')
    expect(clean).not.toContain('abc123')
    expect(clean).not.toContain('eyJabc')
    expect(clean).toContain('D:\\抖音')
    expect(clean).toContain('***')
  })
})

describe('每日故障报告生成', () => {
  it('追加报错与卡顿后生成 Markdown 报告、统计摘要，并脱敏上下文与消息', () => {
    const ts = new Date(2026, 11, 30, 14, 5, 0).getTime()
    const date = formatDateKey(ts)
    const store = new DiagnosticsStore(dir, { getMeta: () => META })

    store.append({
      kind: 'hang', source: 'window', message: '应用窗口无响应 3.2 秒后恢复', durationMs: 3200,
      context: { windowTitle: '视频合并工具', token: 'raw-secret-token', note: 'keep me' }, at: ts,
    })
    store.append({
      kind: 'error', source: 'main', message: '合并失败 password=hunter2 SESSDATA=sess-leak-999', stack: 'Error: 合并失败\n    at merge (index.ts:1:1)',
      context: { cookie: 'SESSDATA=leak-cookie' }, at: ts + 1000,
    })

    const report = store.buildReport(date)
    expect(report.incidents.length).toBe(2)
    expect(report.summary.total).toBe(2)
    expect(report.summary.errors).toBe(1)
    expect(report.summary.hangs).toBe(1)
    expect(report.summary.latestAt).toBe(ts + 1000)
    expect(report.summary.latestMessage).toContain('合并失败')
    expect(existsSync(report.path)).toBe(true)
    expect(existsSync(join(dir, 'diagnostics', 'history', `${date}.jsonl`))).toBe(true)
    expect(readFileSync(join(dir, 'diagnostics', 'history', `${date}.jsonl`), 'utf-8').trim().split('\n').length).toBe(2)

    const md = report.markdown
    expect(md).toContain('# 视频合并工具 · 每日故障报告')
    expect(md).toContain('给 AI 的排查说明')
    expect(md).toContain('npm run check:all')
    expect(md).toContain('应用窗口无响应 3.2 秒后恢复')
    expect(md).toContain('Error: 合并失败')
    expect(md).toContain('"note": "keep me"')
    expect(md).not.toContain('hunter2')
    expect(md).not.toContain('raw-secret-token')
    expect(md).not.toContain('sess-leak-999')
    expect(md).not.toContain('leak-cookie')
    // 摘要的 latestMessage 同样脱敏
    expect(store.getSummary(date).latestMessage).not.toContain('hunter2')
  })
})

describe('录制引擎指标小节（每日故障报告）', () => {
  const ts = new Date(2026, 11, 30, 9, 0, 0).getTime()
  const date = formatDateKey(ts)
  const ENGINE_METRICS = {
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

  it('buildReport(date, { engineMetrics }) 在「今日概览」之后、「给 AI 的排查说明」之前包含录制引擎指标与关键数值', () => {
    const store = new DiagnosticsStore(dir, { getMeta: () => META })
    store.append({ kind: 'error', source: 'main', message: '示例报错', at: ts })

    const report = store.buildReport(date, { engineMetrics: ENGINE_METRICS })
    const md = report.markdown
    expect(md).toContain('## 录制引擎指标')
    expect(md).toContain('- 引擎：video-merger-recorder · v1.0.0 · pid 4321')
    expect(md).toContain('- 运行时长：2 分 5 秒（共 2.1 分钟）')
    expect(md).toContain('- 内存：RSS 85.3 MB / Heap 已用 42.2 MB')
    expect(md).toContain('- 事件循环延迟 p99：12.3 ms')
    expect(md).toContain('- 房间：共 8 个 · 录制中 2 个 · 退避中 1 个')
    expect(md).toContain('- 历史版本：revision 12 / epoch mg1x2y3-a1b2c3:0')
    expect(md).not.toContain('未运行或暂时无法连接')
    expect(md).not.toContain('最近 24 小时')

    const overviewIdx = md.indexOf('## 今日概览')
    const metricsIdx = md.indexOf('## 录制引擎指标')
    const aiIdx = md.indexOf('## 给 AI 的排查说明')
    expect(overviewIdx).toBeGreaterThan(-1)
    expect(metricsIdx).toBeGreaterThan(overviewIdx)
    expect(aiIdx).toBeGreaterThan(metricsIdx)
    // 小节标题与现有段落同级：只出现一次，且前面有空行分隔
    expect(md.split('## 录制引擎指标').length).toBe(2)
    expect(md).toContain('\n\n## 录制引擎指标\n\n- 引擎：')
    expect(md).toContain('\n\n## 给 AI 的排查说明\n')
    // 原有段落仍在
    expect(md).toContain('## 构建与环境')
    expect(md).toContain('## 事件明细')
    expect(md).toContain('示例报错')
  })

  it('buildReport(date, { engineMetrics, engineMetricsTrend }) 的录制引擎小节包含最近 24 小时趋势摘要行', () => {
    const store = new DiagnosticsStore(dir, { getMeta: () => META })
    store.append({ kind: 'error', source: 'main', message: '示例报错', at: ts })
    const report = store.buildReport(date, {
      engineMetrics: ENGINE_METRICS,
      engineMetricsTrend: {
        samples: 720,
        peakRssMB: 210.24,
        peakHeapUsedMB: 90.5,
        peakEventLoopP99Ms: 33.34,
        maxRecording: 4,
        peakBackoffRooms: 2,
      },
    })
    const md = report.markdown
    expect(md).toContain(
      '- 最近 24 小时（720 个采样）：峰值 RSS 210.2 MB · 峰值事件循环延迟 33.3 ms · 最高同时录制 4 路'
    )
    const metricsIdx = md.indexOf('## 录制引擎指标')
    const trendIdx = md.indexOf('最近 24 小时')
    const aiIdx = md.indexOf('## 给 AI 的排查说明')
    expect(metricsIdx).toBeGreaterThan(-1)
    expect(trendIdx).toBeGreaterThan(metricsIdx)
    expect(trendIdx).toBeLessThan(aiIdx)
    expect(md).toContain('- 引擎：video-merger-recorder · v1.0.0 · pid 4321')
    expect(md).not.toContain('undefined')

    // trend 为空摘要（samples=0）时不输出趋势行
    const noTrend = store.buildReport(date, {
      engineMetrics: ENGINE_METRICS,
      engineMetricsTrend: { samples: 0, peakRssMB: null, peakHeapUsedMB: null, peakEventLoopP99Ms: null, maxRecording: null, peakBackoffRooms: null },
    }).markdown
    expect(noTrend).not.toContain('最近 24 小时')
  })

  it('engineMetrics 为 null 时仍输出小节并注明引擎未运行或无法连接', () => {
    const store = new DiagnosticsStore(dir, { getMeta: () => META })
    const md = store.buildReport(date, { engineMetrics: null }).markdown
    expect(md).toContain('## 录制引擎指标')
    expect(md).toContain('- 录制引擎：未运行或暂时无法连接')
    expect(md.indexOf('## 录制引擎指标')).toBeLessThan(md.indexOf('## 给 AI 的排查说明'))
  })

  it('不传 extras 时保持旧行为：报告与落盘文件都不含录制引擎小节；传入 extras 也不改变落盘文件', () => {
    const store = new DiagnosticsStore(dir, { getMeta: () => META })
    store.append({ kind: 'error', source: 'main', message: '落盘示例报错', at: ts })

    const plain = store.buildReport(date)
    expect(plain.markdown).not.toContain('## 录制引擎指标')
    expect(plain.markdown).not.toContain('录制引擎')
    const onDisk = readFileSync(plain.path, 'utf-8')
    expect(onDisk).not.toContain('## 录制引擎指标')

    const withMetrics = store.buildReport(date, { engineMetrics: ENGINE_METRICS })
    expect(withMetrics.markdown).toContain('## 录制引擎指标')
    // 摘要与落盘文件不受 extras 影响
    expect(withMetrics.summary).toEqual(plain.summary)
    expect(readFileSync(withMetrics.path, 'utf-8')).not.toContain('## 录制引擎指标')
  })
})

describe('异常退出检测与正常退出标记', () => {
  it('上次运行只留下 running 心跳时，下次启动补记 unclean-exit；正常结束时不误报', () => {
    const t0 = new Date(2026, 11, 30, 10, 0, 0).getTime()
    const store1 = new DiagnosticsStore(dir, { detectUncleanExit: true, getMeta: () => META })
    store1.beginSession(t0)
    store1.heartbeat(t0 + 30000)

    const store2 = new DiagnosticsStore(dir, { detectUncleanExit: true, getMeta: () => META })
    const res2 = store2.beginSession(t0 + 120000)
    expect(res2.unclean).toBe(true)
    const date = formatDateKey(t0 + 120000)
    const summary = store2.getSummary(date)
    expect(summary.hangs).toBe(1)
    const inc = store2.readIncidents(date)[0]
    expect(inc.kind).toBe('unclean-exit')
    expect(inc.context?.previousCommit).toBe('abc12345')

    store2.endSession(t0 + 150000)
    const store3 = new DiagnosticsStore(dir, { detectUncleanExit: true, getMeta: () => META })
    const res3 = store3.beginSession(t0 + 200000)
    expect(res3.unclean).toBe(false)
  })

  it('开发模式关闭异常退出检测时不产生误报', () => {
    const t0 = new Date(2026, 11, 30, 11, 0, 0).getTime()
    const store1 = new DiagnosticsStore(dir, { detectUncleanExit: false, getMeta: () => META })
    store1.beginSession(t0)
    const store2 = new DiagnosticsStore(dir, { detectUncleanExit: false, getMeta: () => META })
    expect(store2.beginSession(t0 + 1000).unclean).toBe(false)
    expect(store2.readIncidents(formatDateKey(t0))).toHaveLength(0)
  })
})