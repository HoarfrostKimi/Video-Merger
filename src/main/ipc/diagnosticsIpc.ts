// ipc/diagnosticsIpc.ts - 首页健康通知 / 每日故障报告 IPC（复制给 AI、导出 Markdown）
import { ipcMain, app, dialog, type BrowserWindow, type SaveDialogOptions } from 'electron'
import { writeFileSync } from 'fs'
import { join } from 'path'
import { formatDateKey, type DiagnosticsStore } from '../diagnosticsStore'
import { fetchRecorderMetrics } from '../recorderMetrics'
import { readMetricsTrend } from '../metricsHistory'
import { getErrorMessage } from '../../shared/errorMessage'

export interface DiagnosticsIpcDeps {
  store: DiagnosticsStore
  getMainWindow: () => BrowserWindow | null
}

const RENDERER_ALLOWED_KINDS = new Set(['error', 'unhandled-rejection', 'jank', 'hang'])
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function pushDiagnosticsSummary(win: BrowserWindow | null, store: DiagnosticsStore): void {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  try {
    win.webContents.send('diagnostics:updated', store.getSummary())
  } catch {
    // 渲染层不可用时忽略，等恢复/重载后重新拉取
  }
}

export function registerDiagnosticsIpc(deps: DiagnosticsIpcDeps): void {
  const { store, getMainWindow } = deps

  // 渲染层主动上报错误 / 卡顿（只接受白名单类型，字段由 store 统一脱敏与限长）
  ipcMain.handle('diagnostics:report-client', async (_event, payload: unknown) => {
    try {
      const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
      const kind = typeof p.kind === 'string' && RENDERER_ALLOWED_KINDS.has(p.kind) ? p.kind : 'error'
      const message = typeof p.message === 'string' && p.message.trim() ? p.message.trim() : '渲染进程异常'
      const stack = typeof p.stack === 'string' ? p.stack : undefined
      const task = typeof p.task === 'string' ? p.task : undefined
      const durationMs = typeof p.durationMs === 'number' ? p.durationMs : undefined
      store.append({
        kind,
        source: 'renderer',
        message,
        stack,
        durationMs,
        context: task ? { task } : undefined,
      })
      pushDiagnosticsSummary(getMainWindow(), store)
      return { success: true }
    } catch (e) {
      return { success: false, message: getErrorMessage(e, '记录诊断事件失败') }
    }
  })

  ipcMain.handle('diagnostics:getSummary', async () => {
    try {
      store.ensureToday()
      return { success: true, data: store.getSummary() }
    } catch (e) {
      return { success: false, message: getErrorMessage(e, '读取健康状态失败') }
    }
  })

  ipcMain.handle('diagnostics:getReport', async (_event, date?: unknown) => {
    try {
      const day = typeof date === 'string' && DATE_RE.test(date) ? date : formatDateKey()
      // 附加录制引擎实时指标：取不到时为 null，报告仍会输出「未运行或暂时无法连接」状态小节
      const userDataDir = app.getPath('userData')
      const engineMetrics = await fetchRecorderMetrics(userDataDir)
      // 最近 24 小时趋势摘要（同步读小文件，异常在 readMetricsTrend 内部吞掉返回空摘要）
      const engineMetricsTrend = readMetricsTrend(userDataDir)
      const report = store.buildReport(day, { engineMetrics, engineMetricsTrend })
      return {
        success: true,
        data: { date: report.date, path: report.path, markdown: report.markdown, summary: report.summary },
      }
    } catch (e) {
      return { success: false, message: getErrorMessage(e, '生成故障报告失败') }
    }
  })

  ipcMain.handle('diagnostics:exportReport', async (_event, date?: unknown) => {
    try {
      const day = typeof date === 'string' && DATE_RE.test(date) ? date : formatDateKey()
      const userDataDir = app.getPath('userData')
      const engineMetrics = await fetchRecorderMetrics(userDataDir)
      const engineMetricsTrend = readMetricsTrend(userDataDir)
      const report = store.buildReport(day, { engineMetrics, engineMetricsTrend })
      const opts: SaveDialogOptions = {
        title: '导出每日故障报告（可交给 AI）',
        defaultPath: join(app.getPath('desktop'), `video-merger-故障报告-${report.date}.md`),
        filters: [{ name: 'Markdown 文档', extensions: ['md'] }],
      }
      const mainWindow = getMainWindow()
      const res = mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showSaveDialog(mainWindow, opts)
        : await dialog.showSaveDialog(opts)
      if (res.canceled || !res.filePath) return { success: true, data: { canceled: true } }
      writeFileSync(res.filePath, report.markdown, 'utf-8')
      return { success: true, data: { canceled: false, filePath: res.filePath, date: report.date } }
    } catch (e) {
      return { success: false, message: getErrorMessage(e, '导出故障报告失败') }
    }
  })
}