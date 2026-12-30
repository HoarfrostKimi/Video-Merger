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