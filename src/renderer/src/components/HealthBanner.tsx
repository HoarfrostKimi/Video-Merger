import React, { useCallback, useEffect, useState } from 'react'
import { message } from 'antd'
import { CloseOutlined, CopyOutlined, DownloadOutlined, ExclamationCircleFilled } from '@ant-design/icons'
import { getErrorMessage } from '../../../shared/errorMessage'

const DISMISS_STORAGE_KEY = 'vm_health_dismissed_at'

function readDismissedAt(): number {
  try {
    const raw = localStorage.getItem(DISMISS_STORAGE_KEY)
    const n = raw ? Number(raw) : 0
    return Number.isFinite(n) ? n : 0
  } catch {
    return 0
  }
}

function clockText(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function describeSummary(summary: DiagnosticSummary): { title: string; detail: string } {
  const hasHang = summary.hangs > 0
  const hasError = summary.errors > 0
  let title = `今天记录了 ${summary.total} 条异常`
  if (hasHang && hasError) title = `今天记录了 ${summary.total} 条异常（卡顿 ${summary.hangs} · 报错 ${summary.errors}）`
  else if (hasHang) title = `检测到应用卡顿/异常退出 ${summary.hangs} 次`
  else if (hasError) title = `今天记录了 ${summary.errors} 条运行报错`
  const latest = summary.latestAt ? `${clockText(summary.latestAt)} · ${summary.latestMessage}` : ''
  return { title, detail: latest ? `最近一次 ${latest}` : '' }
}

function copyTextFallback(text: string): boolean {
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    ta.style.top = '0'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

const HealthBanner: React.FC = () => {
  const [summary, setSummary] = useState<DiagnosticSummary | null>(null)
  const [dismissedAt, setDismissedAt] = useState<number>(readDismissedAt)
  const [copying, setCopying] = useState(false)
  const [exporting, setExporting] = useState(false)

  useEffect(() => {
    if (!window.api?.getDiagnosticSummary) return
    let alive = true
    window.api.getDiagnosticSummary()
      .then((s) => { if (alive) setSummary(s) })
      .catch(() => { /* 健康摘要读取失败不打扰主界面 */ })
    const off = window.api.onDiagnosticUpdated?.((s) => { if (alive) setSummary(s) })
    return () => {
      alive = false
      off?.()
    }
  }, [])

  const handleCopy = useCallback(async () => {
    if (!window.api?.getDiagnosticReport) return
    setCopying(true)
    try {
      const report = await window.api.getDiagnosticReport()
      let ok = false
      try {
        await navigator.clipboard.writeText(report.markdown)
        ok = true
      } catch {
        ok = copyTextFallback(report.markdown)
      }
      if (ok) message.success('今日故障报告已复制，直接粘贴给 AI 即可')
      else message.error('复制失败，请点击「导出」保存 Markdown 后再交给 AI')
    } catch (e) {
      message.error(getErrorMessage(e, '生成故障报告失败'))
    } finally {
      setCopying(false)
    }
  }, [])

  const handleExport = useCallback(async () => {
    if (!window.api?.exportDiagnosticReport) return
    setExporting(true)
    try {
      const res = await window.api.exportDiagnosticReport()
      if (!res.canceled && res.filePath) message.success(`故障报告已导出：${res.filePath}`)
    } catch (e) {
      message.error(getErrorMessage(e, '导出故障报告失败'))
    } finally {
      setExporting(false)
    }
  }, [])

  const handleDismiss = useCallback(() => {
    const ts = summary?.latestAt || Date.now()
    try { localStorage.setItem(DISMISS_STORAGE_KEY, String(ts)) } catch { /* ignore */ }
    setDismissedAt(ts)
  }, [summary])

  if (!summary || summary.total <= 0 || !summary.latestAt || summary.latestAt <= dismissedAt) return null
  const { title, detail } = describeSummary(summary)

  return (
    <section className="vm-health-banner" role="status" aria-live="polite">
      <span className="vm-health-icon" aria-hidden="true"><ExclamationCircleFilled /></span>
      <div className="vm-health-body">
        <div className="vm-health-title">
          <span>{title}</span>
          <span className="vm-health-tag">需要关注</span>
        </div>
        {detail && <div className="vm-health-detail">{detail}</div>}
        <div className="vm-health-hint">可复制今日故障报告直接交给 AI 排查；报告已自动脱敏，AI 修完会按项目流程自检并更新日志。</div>
      </div>
      <div className="vm-health-actions">
        <button type="button" className="vm-health-btn is-primary" onClick={() => { void handleCopy() }} disabled={copying}>
          <CopyOutlined />
          <span>{copying ? '生成中...' : '复制报告给 AI'}</span>
        </button>
        <button type="button" className="vm-health-btn" onClick={() => { void handleExport() }} disabled={exporting} title="导出今日 Markdown 故障报告">
          <DownloadOutlined />
          <span>{exporting ? '导出中...' : '导出'}</span>
        </button>
        <button type="button" className="vm-health-close" onClick={handleDismiss} title="知道了，有新异常再提醒" aria-label="忽略本次提醒">
          <CloseOutlined />
        </button>
      </div>
    </section>
  )
}

export default HealthBanner