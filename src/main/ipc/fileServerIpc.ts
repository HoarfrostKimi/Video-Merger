// ipc/fileServerIpc.ts - 本地文件服务相关 IPC（注册单个/批量文件供扩展下载、查询完成状态）
// 安全约束：只允许注册配置输出目录内的文件，避免渲染层把磁盘任意文件暴露给本机 HTTP 服务。
import { ipcMain } from 'electron'
import { loadConfig } from '../config'
import { isPathUnderBases } from '../pathUtils'
import { registerFileForServe, registerFilesForServe, getUploadDone } from '../fileServer'
import { getErrorMessage } from '../../shared/errorMessage'

export function registerFileServerIpc(): void {
  ipcMain.handle('fileServer:register', async (_event, filePath: string) => {
    try {
      if (typeof filePath !== 'string' || !filePath) return { success: false, message: '文件路径不合法' }
      const cfg = loadConfig()
      if (!cfg.outputFolder || !isPathUnderBases(filePath, [cfg.outputFolder])) {
        return { success: false, message: '只能注册输出目录内的文件' }
      }
      const url = await registerFileForServe(filePath)
      return { success: true, data: url }
    } catch (error) {
      return { success: false, message: getErrorMessage(error, '文件服务启动失败') }
    }
  })

  ipcMain.handle('fileServer:registerBatch', async (_event, filePaths: unknown) => {
    try {
      if (!Array.isArray(filePaths) || filePaths.length === 0 || !filePaths.every((p) => typeof p === 'string')) {
        return { success: false, message: '文件列表不合法' }
      }
      const cfg = loadConfig()
      if (!cfg.outputFolder || !filePaths.every((p) => isPathUnderBases(p as string, [cfg.outputFolder]))) {
        return { success: false, message: '只能注册输出目录内的文件' }
      }
      const urls = await registerFilesForServe(filePaths as string[])
      return { success: true, data: urls }
    } catch (error) {
      return { success: false, message: getErrorMessage(error, '文件服务启动失败') }
    }
  })

  ipcMain.handle('fileServer:checkDone', () => {
    return getUploadDone()
  })
}
