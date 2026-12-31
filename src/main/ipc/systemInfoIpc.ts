// ipc/systemInfoIpc.ts - 系统健康、构建版本信息与一键导出脱敏诊断包 IPC
import { ipcMain, app, dialog, type BrowserWindow, type SaveDialogOptions } from 'electron'
import { join } from 'path'
import { writeFileSync } from 'fs'
import { isFfmpegAvailable, getActiveMergeCount } from '../ffmpeg'
import { loadConfig } from '../config'
import { getIsMerging } from '../mergeState'
import { buildDiagnosticsZip } from '../diagnostics'
import { getErrorMessage } from '../../shared/errorMessage'

export interface SystemInfoIpcDeps {
  getMainWindow: () => BrowserWindow | null
  getRuntimeStatus: () => Record<string, unknown>
}

/** 统一的构建信息对象（供查询接口与诊断包共用同一份字段） */
export function getBuildInfoPayload(): Record<string, unknown> {
  return {
    ...__APP_BUILD_INFO__,
    appVersion: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    packaged: app.isPackaged,
  }
}

export function registerSystemInfoIpc(deps: SystemInfoIpcDeps): void {
  ipcMain.handle('app:checkFfmpeg', async () => {
    const ok = await isFfmpegAvailable()
    return { success: true, data: { ok } }
  })

  ipcMain.handle('app:getBuildInfo', async () => ({
    success: true,
    data: getBuildInfoPayload(),
  }))

  ipcMain.handle('app:exportDiagnostics', async () => {
    try {
      const pad = (n: number): string => String(n).padStart(2, '0')
      const d = new Date()
      const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
      const opts: SaveDialogOptions = {
        title: '导出诊断包（配置已脱敏）',
        defaultPath: join(app.getPath('desktop'), `video-merger-诊断包-${stamp}.zip`),
        filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
      }
      const mainWindow = deps.getMainWindow()
      const res = mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showSaveDialog(mainWindow, opts)
        : await dialog.showSaveDialog(opts)
      if (res.canceled || !res.filePath) return { success: true, data: { canceled: true } }

      const zip = buildDiagnosticsZip({
        userDataDir: app.getPath('userData'),
        config: loadConfig(),
        buildInfo: getBuildInfoPayload(),
        status: deps.getRuntimeStatus(),
      })
      writeFileSync(res.filePath, Buffer.from(zip.data))
      return { success: true, data: { canceled: false, filePath: res.filePath, screenshots: zip.includedScreenshots } }
    } catch (error) {
      return { success: false, message: getErrorMessage(error, '导出诊断包失败') }
    }
  })
}
