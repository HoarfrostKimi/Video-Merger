// diagnosticsStore.ts - 每日故障报告与运行健康存储（纯 Node，无 Electron 依赖）
// 每次未捕获报错 / 窗口无响应 / 事件循环卡顿 / 异常退出都落盘到 diagnostics/history，
// 并即时重写 diagnostics/daily/YYYY-MM-DD.md，可直接复制或导出交给 AI 排障。
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { formatRecorderMetricsSection, type RecorderMetricsTrend } from './recorderMetrics'

export type DiagnosticKind = 'error' | 'unhandled-rejection' | 'hang' | 'jank' | 'crash' | 'unclean-exit' | 'info' | string

export interface DiagnosticIncidentInput {
  kind: DiagnosticKind
  source?: string
  message: string
  stack?: string
  context?: Record<string, unknown>
  durationMs?: number
  at?: number
}

export interface DiagnosticIncident {
  id: string
  ts: number
  kind: DiagnosticKind
  source: string
  message: string
  stack?: string
  context?: Record<string, unknown>
  durationMs?: number
}

export interface DiagnosticSummary {
  date: string
  total: number
  errors: number
  hangs: number
  latestAt: number | null
  latestMessage: string
  latestKind: string
  reportPath: string
}

export interface DailyDiagnosticReport {
  date: string
  path: string
  markdown: string
  incidents: DiagnosticIncident[]
  summary: DiagnosticSummary
}

export interface DiagnosticMeta {
  buildInfo?: Record<string, unknown>
  runtime?: Record<string, unknown>
}

export interface DiagnosticsStoreOptions {
  /** 默认 true；开发模式可关闭，避免开发期重启被记为异常退出 */
  detectUncleanExit?: boolean
  getMeta?: () => DiagnosticMeta
}

/** buildReport 的附加数据（只影响本次生成的报告内容，不改变落盘文件） */
export interface DiagnosticReportExtras {
  /**
   * 录制引擎 /metrics 白名单快照：
   * - undefined：不输出「录制引擎指标」小节（保持旧报告格式，写盘路径走这里）；
   * - null：报告仍输出该小节并注明「未运行或暂时无法连接」，便于排查引擎没起的情况。
   */
  engineMetrics?: Record<string, unknown> | null
  /**
   * 录制引擎指标最近 24 小时趋势摘要（metricsHistory.readMetricsTrend 的返回值，结构兼容 RecorderMetricsTrend）：
   * - undefined / null / samples<=0：不输出趋势行，保持旧报告格式；
   * - samples>0：在「录制引擎指标」小节追加一行峰值摘要。
   */
  engineMetricsTrend?: RecorderMetricsTrend | null
}

const MAX_INCIDENTS_PER_DAY = 120
const MAX_MESSAGE_CHARS = 1500
const MAX_STACK_CHARS = 6000
const KEEP_DAYS = 14

const HANG_KINDS = new Set(['hang', 'jank', 'unclean-exit'])
const KIND_LABEL: Record<string, string> = {
  error: '报错',
  'unhandled-rejection': '未处理 Promise',
  hang: '界面无响应',
  jank: '运行卡顿',
  crash: '进程崩溃',
  'unclean-exit': '异常退出',
  info: '提示',
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地日期键 YYYY-MM-DD（每日报告按用户本地时区切分） */
export function formatDateKey(input: Date | number = new Date()): string {
  const d = input instanceof Date ? input : new Date(input)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function formatDateTime(ts: number): string {
  return `${formatDateKey(ts)} ${formatTime(ts)}`
}

/** 日志脱敏：去掉密码 / token / cookie / SESSDATA 等敏感值，避免报告交给 AI 时泄漏 */
export function redactDiagnosticText(input: unknown): string {
  let text = input === undefined || input === null ? '' : String(input)
  // JSON / key=value / key: value 形式
  text = text.replace(
    /(["']?(?:password|passwd|pwd|token|secret|passkey|cookie|credential|authorization|controlpassword|sessdata|bili_jct|dedeuserid|buvid3|csrf|sessionid)["']?\s*[:=]\s*["']?)([^"'\s,;}\n]+)/gi,
    '$1***'
  )
  // Cookie 串里的 SESSDATA=xxx
  text = text.replace(/\b(SESSDATA|bili_jct|DedeUserID|buvid3|sessionid)=([^;\s,]+)/gi, '$1=***')
  // Authorization: Bearer xxx
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
  return text
}

function sanitizeContext(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[深度超限]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactDiagnosticText(value).slice(0, 2000)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.slice(-30).map((v) => sanitizeContext(v, depth + 1))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 40)
    for (const [k, v] of entries) {
      if (/password|passwd|token|secret|passkey|cookie|credential|authorization|session/i.test(k)) {
        out[k] = v ? '***' : v
      } else {
        out[k] = sanitizeContext(v, depth + 1)
      }
    }
    return out
  }
  return redactDiagnosticText(String(value))
}

function countFromIncidents(incidents: DiagnosticIncident[]): { errors: number; hangs: number } {
  let hangs = 0
  let errors = 0
  for (const inc of incidents) {
    if (HANG_KINDS.has(inc.kind)) hangs++
    else if (inc.kind !== 'info') errors++
  }
  return { errors, hangs }
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n...[已截断，原长 ${text.length} 字符]`
}

function kindLabel(kind: string): string {
  return KIND_LABEL[kind] || kind
}

function formatDuration(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)} 秒`
}

export class DiagnosticsStore {
  private readonly dir: string
  private readonly dailyDir: string
  private readonly historyDir: string
  private readonly runtimeFile: string
  private readonly detectUncleanExit: boolean
  private readonly getMeta: () => DiagnosticMeta
  private sessionStartedAt = 0
  private lastEnsuredDate = ''

  constructor(userDataDir: string, options: DiagnosticsStoreOptions = {}) {
    this.dir = join(userDataDir, 'diagnostics')
    this.dailyDir = join(this.dir, 'daily')
    this.historyDir = join(this.dir, 'history')
    this.runtimeFile = join(this.dir, 'runtime.json')
    this.detectUncleanExit = options.detectUncleanExit !== false
    this.getMeta = options.getMeta || (() => ({}))
  }

  get dailyDirPath(): string {
    return this.dailyDir
  }

  get historyDirPath(): string {
    return this.historyDir
  }

  dailyPath(date: string): string {
    return join(this.dailyDir, `${date}.md`)
  }

  historyPath(date: string): string {
    return join(this.historyDir, `${date}.jsonl`)
  }

  private ensureDirs(): void {
    if (!existsSync(this.dailyDir)) mkdirSync(this.dailyDir, { recursive: true })
    if (!existsSync(this.historyDir)) mkdirSync(this.historyDir, { recursive: true })
  }

  private writeFileAtomic(path: string, content: string): void {
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, content, 'utf-8')
    renameSync(tmp, path)
  }

  readIncidents(date = formatDateKey()): DiagnosticIncident[] {
    const path = this.historyPath(date)
    if (!existsSync(path)) return []
    const out: DiagnosticIncident[] = []
    try {
      const lines = readFileSync(path, 'utf-8').split(/\r?\n/)
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed) as DiagnosticIncident
          if (parsed && typeof parsed.ts === 'number' && typeof parsed.message === 'string') out.push(parsed)
        } catch {
          // 单行损坏不影响其它记录
        }
      }
    } catch {
      return []
    }
    return out
  }

  /** 追加一条故障事件，立即刷新当天 Markdown 报告；存储自身失败不会抛给业务调用方 */
  append(input: DiagnosticIncidentInput): DiagnosticIncident | null {
    try {
      this.ensureDirs()
      const ts = typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : Date.now()
      const date = formatDateKey(ts)
      if (existsSync(this.historyPath(date)) && statSync(this.historyPath(date)).size > 1.5 * 1024 * 1024) {
        return null
      }
      const existing = this.readIncidents(date)
      if (existing.length >= MAX_INCIDENTS_PER_DAY) return null
      const incident: DiagnosticIncident = {
        id: randomUUID().slice(0, 12),
        ts,
        kind: input.kind || 'error',
        source: input.source || 'app',
        message: redactDiagnosticText(input.message || '未知错误').slice(0, MAX_MESSAGE_CHARS),
      }
      if (input.durationMs !== undefined && Number.isFinite(input.durationMs)) {
        incident.durationMs = Math.max(0, Math.round(input.durationMs))
      }
      if (input.stack) incident.stack = truncate(redactDiagnosticText(input.stack), MAX_STACK_CHARS)
      if (input.context && typeof input.context === 'object') {
        const ctx = sanitizeContext(input.context)
        if (ctx && typeof ctx === 'object' && !Array.isArray(ctx)) incident.context = ctx as Record<string, unknown>
      }
      writeFileSync(this.historyPath(date), `${JSON.stringify(incident)}\n`, { flag: 'a', encoding: 'utf-8' })
      this.writeDailyReport(date, [...existing, incident])
      return incident
    } catch {
      return null
    }
  }

  private buildMarkdown(date: string, incidents: DiagnosticIncident[], extras?: DiagnosticReportExtras): string {
    let meta: DiagnosticMeta
    try {
      meta = this.getMeta() || {}
    } catch {
      meta = {}
    }
    const counts = countFromIncidents(incidents)
    const latest = incidents.length > 0 ? incidents[incidents.length - 1] : null
    const buildInfo = meta.buildInfo || {}
    const runtime = meta.runtime || {}

    const lines: string[] = []
    lines.push(`# 视频合并工具 · 每日故障报告（${date}）`)
    lines.push('')
    lines.push('> 本文件由应用自动生成并已脱敏，可直接交给 AI 用于定位和修复 bug。')
    lines.push('')
    lines.push('## 构建与环境')
    lines.push('')
    if (Object.keys(buildInfo).length > 0) {
      lines.push(`- 版本：${buildInfo.version || 'unknown'}（commit ${buildInfo.commit || 'unknown'}${buildInfo.branch ? ` · ${buildInfo.branch}` : ''}）`)
      if (buildInfo.builtAt) lines.push(`- 构建时间：${redactDiagnosticText(buildInfo.builtAt)}`)
      if (buildInfo.electron) lines.push(`- Electron ${buildInfo.electron} / Chrome ${buildInfo.chrome || 'unknown'} / Node ${buildInfo.node || 'unknown'}`)
      if (buildInfo.appVersion) lines.push(`- 应用版本：${buildInfo.appVersion}`)
      if (buildInfo.platform) lines.push(`- 平台：${buildInfo.platform}`)
    } else {
      lines.push('- 版本信息：未提供')
    }
    lines.push(`- 报告生成时间：${formatDateTime(Date.now())}`)
    if (Object.keys(runtime).length > 0) {
      lines.push(`- 生成时运行状态：${JSON.stringify(sanitizeContext(runtime))}`)
    }
    lines.push('')
    lines.push('## 今日概览')
    lines.push('')
    lines.push(`- 异常总数：${incidents.length}（报错 ${counts.errors} 条 / 卡顿与异常退出 ${counts.hangs} 条）`)
    if (latest) {
      lines.push(`- 最近一次：${formatDateTime(latest.ts)} · ${kindLabel(latest.kind)} · ${latest.message.slice(0, 120)}`)
    } else {
      lines.push('- 最近一次：无')
    }
    lines.push('')
    // 录制引擎指标（仅按需附加在「今日概览」之后、「给 AI 的排查说明」之前；无 extras 时不输出，保持旧格式）
    const engineMetricsLines = formatRecorderMetricsSection(extras?.engineMetrics, extras?.engineMetricsTrend)
    if (engineMetricsLines.length > 0) lines.push(...engineMetricsLines)
    lines.push('## 给 AI 的排查说明')
    lines.push('')
    lines.push('请先阅读仓库根目录的 `AGENTS.md`，然后按下面的流程处理本报告：')
    lines.push('')
    lines.push('1. 从「事件明细」里挑出报错/卡顿的根因（优先看 stack、source、context 和发生时间前后的事件）。')
    lines.push('2. 用 `CODEMAP.md` / `docs/AI-ONBOARDING.md` 定位相关模块，先复现或补一个能稳定失败的测试。')
    lines.push('3. 做最小必要修复，避免顺手改无关逻辑；修完运行 `npm run check:all`，全部通过才提交。')
    lines.push('4. 用 `npm run change -- 修复 "说明"` 记录到 `CHANGELOG.md`；需要时跑 `npm run map`。')
    lines.push('5. 只在本地 `git commit`（除非用户明确要求，否则不要 push）；最后告诉用户改了什么、怎么验证。')
    lines.push('')
    lines.push('## 事件明细')
    lines.push('')
    if (incidents.length === 0) {
      lines.push('今天没有记录到异常。')
      lines.push('')
    } else {
      const shown = incidents.slice(-80).reverse()
      if (incidents.length > shown.length) {
        lines.push(`> 仅展示最近 ${shown.length} 条，当天共 ${incidents.length} 条；完整 JSONL 在 \`diagnostics/history/${date}.jsonl\`。`)
        lines.push('')
      }
      shown.forEach((inc, idx) => {
        const duration = formatDuration(inc.durationMs)
        lines.push(`### ${idx + 1}. [${kindLabel(inc.kind)}] ${formatDateTime(inc.ts)} · ${inc.source}`)
        lines.push('')
        lines.push(`- 类型：\`${inc.kind}\``)
        lines.push(`- 来源：\`${inc.source}\``)
        if (duration) lines.push(`- 持续：${duration}`)
        lines.push(`- 信息：${inc.message}`)
        if (inc.context && Object.keys(inc.context).length > 0) {
          lines.push('- 上下文：')
          lines.push('```json')
          lines.push(JSON.stringify(inc.context, null, 2))
          lines.push('```')
        }
        if (inc.stack) {
          lines.push('- 堆栈：')
          lines.push('```text')
          lines.push(inc.stack)
          lines.push('```')
        }
        lines.push('')
      })
    }
    return lines.join('\n')
  }

  private writeDailyReport(date: string, incidents: DiagnosticIncident[]): void {
    const markdown = this.buildMarkdown(date, incidents)
    this.writeFileAtomic(this.dailyPath(date), markdown)
  }

  private pruneOldDays(todayDate: string): void {
    try {
      const today = new Date(`${todayDate}T00:00:00`)
      const cutoff = new Date(today.getTime() - KEEP_DAYS * 24 * 60 * 60 * 1000)
      const cutoffKey = formatDateKey(cutoff)
      for (const dir of [this.dailyDir, this.historyDir]) {
        if (!existsSync(dir)) continue
        for (const name of readdirSync(dir)) {
          const m = name.match(/^(\d{4}-\d{2}-\d{2})\.(md|jsonl)$/)
          if (m && m[1] < cutoffKey) {
            try { unlinkSync(join(dir, name)) } catch { /* ignore */ }
          }
        }
      }
    } catch {
      // 清理旧报告失败不影响主流程
    }
  }

  /** 启动时确保当天报告文件存在并清理过期报告 */
  ensureToday(date = formatDateKey()): void {
    try {
      this.ensureDirs()
      if (!existsSync(this.dailyPath(date))) {
        this.writeDailyReport(date, this.readIncidents(date))
      }
      if (this.lastEnsuredDate !== date) {
        this.pruneOldDays(date)
        this.lastEnsuredDate = date
      }
    } catch {
      // ignore
    }
  }

  buildReport(date = formatDateKey(), extras?: DiagnosticReportExtras): DailyDiagnosticReport {
    this.ensureToday(date)
    const incidents = this.readIncidents(date)
    const counts = countFromIncidents(incidents)
    const latest = incidents.length > 0 ? incidents[incidents.length - 1] : null
    return {
      date,
      path: this.dailyPath(date),
      markdown: this.buildMarkdown(date, incidents, extras),
      incidents,
      summary: {
        date,
        total: incidents.length,
        errors: counts.errors,
        hangs: counts.hangs,
        latestAt: latest ? latest.ts : null,
        latestMessage: latest ? latest.message.slice(0, 140) : '',
        latestKind: latest ? latest.kind : '',
        reportPath: this.dailyPath(date),
      },
    }
  }

  getSummary(date = formatDateKey()): DiagnosticSummary {
    const incidents = this.readIncidents(date)
    const counts = countFromIncidents(incidents)
    const latest = incidents.length > 0 ? incidents[incidents.length - 1] : null
    return {
      date,
      total: incidents.length,
      errors: counts.errors,
      hangs: counts.hangs,
      latestAt: latest ? latest.ts : null,
      latestMessage: latest ? latest.message.slice(0, 140) : '',
      latestKind: latest ? latest.kind : '',
      reportPath: this.dailyPath(date),
    }
  }

  private writeRuntime(payload: Record<string, unknown>): void {
    try {
      this.ensureDirs()
      const meta = this.getMeta() || {}
      const buildInfo = meta.buildInfo || {}
      this.writeFileAtomic(
        this.runtimeFile,
        JSON.stringify({
          ...payload,
          version: buildInfo.version || '',
          commit: buildInfo.commit || '',
        }, null, 2)
      )
    } catch {
      // ignore
    }
  }

  /**
   * 启动会话：如果上次运行留下了 running:true 的心跳（崩溃/被强杀/卡死强关），补记一条异常退出事件。
   * 返回是否检测到上次异常退出。
   */
  beginSession(now = Date.now()): { unclean: boolean } {
    let unclean = false
    if (this.detectUncleanExit) {
      try {
        if (existsSync(this.runtimeFile)) {
          const prev = JSON.parse(readFileSync(this.runtimeFile, 'utf-8')) as Record<string, unknown>
          if (prev && prev.running === true && typeof prev.lastAliveAt === 'number') {
            const awayMs = Math.max(0, now - (prev.lastAliveAt as number))
            const inc = this.append({
              kind: 'unclean-exit',
              source: 'watchdog',
              message: `上次运行未正常退出（最后心跳 ${formatDateTime(prev.lastAliveAt as number)}），可能是崩溃、卡死或被强制关闭`,
              context: {
                previousVersion: prev.version,
                previousCommit: prev.commit,
                lastAliveAt: prev.lastAliveAt,
                awayMs,
              },
              at: now,
            })
            unclean = !!inc
          }
        }
      } catch {
        // runtime.json 损坏不阻塞启动
      }
    }
    this.sessionStartedAt = now
    this.writeRuntime({ running: true, clean: false, startedAt: now, lastAliveAt: now })
    this.ensureToday(formatDateKey(now))
    return { unclean }
  }

  /** 周期性心跳 + 跨天自动切新报告；任何失败静默忽略，避免影响主进程 */
  heartbeat(now = Date.now()): void {
    if (!this.sessionStartedAt) this.sessionStartedAt = now
    try {
      this.ensureToday(formatDateKey(now))
      this.writeRuntime({ running: true, clean: false, startedAt: this.sessionStartedAt, lastAliveAt: now })
    } catch {
      // ignore
    }
  }

  /** 正常退出：标记 clean，避免下次启动误报异常退出 */
  endSession(now = Date.now()): void {
    this.writeRuntime({ running: false, clean: true, startedAt: this.sessionStartedAt, lastAliveAt: now, endedAt: now })
  }
}