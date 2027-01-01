import { contextBridge, ipcRenderer } from 'electron'

interface DiagnosticSummaryPayload {
  date: string
  total: number
  errors: number
  hangs: number
  latestAt: number | null
  latestMessage: string
  latestKind: string
  reportPath: string
}

type RecordingApiMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

interface RecordingApiResult {
  ok: boolean
  status: number
  data?: unknown
  error?: string
}

/**
 * 调用 IPC 接口并自动解包返回结果
 * 后端统一返回 { success, data?, message? } 格式
 * 成功时返回 data，失败时抛出错误
 */
async function invokeApi<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  const result = await ipcRenderer.invoke(channel, ...args)
  if (result && typeof result === 'object' && 'success' in result) {
    if (!result.success) {
      throw new Error(result.message || '操作失败')
    }
    return result.data
  }
  return result
}

// 暴露给渲染进程的 API
const api = {
  // 配置管理
  loadConfig: () => invokeApi('config:load'),
  saveConfig: (config: Record<string, unknown>) => invokeApi('config:save', config),

  // 文件夹操作
  selectFolder: (autoSave?: boolean) => invokeApi('dialog:selectFolder', autoSave),
  selectOutputFolder: () => invokeApi('dialog:selectOutputFolder'),
  openDirectory: (path: string) => invokeApi('dialog:openDirectory', path),
  openExternal: (url: string) => invokeApi('dialog:openExternal', url),

  // 文件扫描
scanFlvFiles: (folderPath: string | string[], maxIntervalHours?: number, outputFolder?: string, _unused?: string, folderPath2?: string, bypassCache?: boolean) => invokeApi('scan:flvFiles', folderPath, maxIntervalHours, outputFolder, _unused, folderPath2, bypassCache),

  // 视频处理
  getVideoInfo: (filePath: string) => invokeApi('video:getInfo', filePath),
  mergeVideos: (filePaths: string[], outputPath: string) =>
    invokeApi('video:merge', filePaths, outputPath),
  convertVideo: (filePath: string, outputPath: string) =>
    invokeApi('video:convert', filePath, outputPath),
  cancelMergeTask: (taskId: string) => invokeApi('merge:cancel', taskId),
  cancelAllMerges: () => invokeApi('merge:cancelAll'),
  checkFfmpeg: () => invokeApi('app:checkFfmpeg'),
  getBiliStatus: () => invokeApi('bili:getStatus'),
  getBuildInfo: () => invokeApi('app:getBuildInfo'),
  getRecordingConsoleStatus: () => invokeApi('recording:getStatus'),
  retryRecordingConsole: () => invokeApi('recording:retry'),
  openRecordingMonitorWall: () => invokeApi<{ success?: boolean; message?: string }>('recording:openMonitorWall'),
  /** 录播平台扫码登录：打开独立登录窗口 / 读取登录 Cookie / 取消 */
  startPlatformLogin: (platform: string) => invokeApi<{ ok?: boolean }>('recorder:platformLoginStart', platform),
  finishPlatformLogin: (platform: string) =>
    invokeApi<{ ok?: boolean; cookie?: string; missing?: string[]; message?: string }>('recorder:platformLoginFinish', platform),
  cancelPlatformLogin: (platform: string) => invokeApi<{ ok?: boolean }>('recorder:platformLoginCancel', platform),
  openRecordingPlayer: (payload: { videoId: string; baseUrl: string; title?: string; poster?: string }) =>
    invokeApi<{ success?: boolean; message?: string }>('recording:openPlayer', payload),
  mergeRecordingVideo: (videoId: string) => invokeApi<{ success?: boolean; message?: string; data?: { outputPath?: string } }>('recording:mergeVideo', videoId),
  resizeRecordingPlayer: (size: { width: number; height: number }) =>
    invokeApi<{ success?: boolean }>('recording:resizePlayer', size),
  togglePlayerAlwaysOnTop: () => invokeApi<{ success?: boolean; alwaysOnTop?: boolean }>('recording:togglePlayerAlwaysOnTop'),
  getRecordingPlayerPayload: () => invokeApi<{ videoId: string; baseUrl: string; title?: string; poster?: string } | null>('recording:getPlayerPayload'),
  /** 独立播放器窗口监听主进程推送的播放场次与控制命令 */
  onRecordingPlayerLoad: (callback: (payload: { videoId: string; baseUrl: string; title?: string; poster?: string }) => void) => {
    const handler = (_e: unknown, payload: { videoId: string; baseUrl: string; title?: string; poster?: string }) => callback(payload)
    ipcRenderer.on('recording-player:load', handler)
    return () => ipcRenderer.removeListener('recording-player:load', handler)
  },
  onRecordingPlayerControl: (callback: (action: string) => void) => {
    const handler = (_e: unknown, action: string) => callback(action)
    ipcRenderer.on('recording-player:control', handler)
    return () => ipcRenderer.removeListener('recording-player:control', handler)
  },
  /** 同步监控室要订阅的抖音直播间实时弹幕，由主进程维护长连接 */
  syncLiveDanmaku: (rooms: Array<{ roomId: string; channelId: string; liveId?: string }>) =>
    invokeApi('live-danmaku:sync', { rooms }),
  /** 监听主进程转发来的直播间实时弹幕 */
  onLiveDanmaku: (
    callback: (msg: { roomId: string; text: string; user: string; ts: number }) => void,
  ) => {
    const handler = (_e: unknown, msg: { roomId: string; text: string; user: string; ts: number }) => callback(msg)
    ipcRenderer.on('live-danmaku:message', handler)
    return () => ipcRenderer.removeListener('live-danmaku:message', handler)
  },
  requestRecordingApi: (payload: { method?: RecordingApiMethod; path: string; body?: unknown }): Promise<RecordingApiResult> =>
    invokeApi('recording:api', payload),
  onRecordingUpdated: (callback: (event: { type: string; at: number }) => void) => {
    const handler = (_e: unknown, event: { type: string; at: number }) => callback(event)
    ipcRenderer.on('recording:updated', handler)
    return () => ipcRenderer.removeListener('recording:updated', handler)
  },
  exportDiagnostics: () => invokeApi('app:exportDiagnostics'),

  // 每日故障报告 / 首页健康通知
  getDiagnosticSummary: () => invokeApi('diagnostics:getSummary'),
  getDiagnosticReport: (date?: string) => invokeApi('diagnostics:getReport', date),
  exportDiagnosticReport: (date?: string) => invokeApi('diagnostics:exportReport', date),
  reportDiagnosticEvent: (payload: { kind: string; message: string; stack?: string; task?: string; durationMs?: number }) =>
    invokeApi('diagnostics:report-client', payload),
  /** 监听今日健康摘要变化（主进程/渲染进程新增报错或卡顿后推送） */
  onDiagnosticUpdated: (callback: (summary: DiagnosticSummaryPayload) => void) => {
    const handler = (_e: unknown, summary: DiagnosticSummaryPayload) => callback(summary)
    ipcRenderer.on('diagnostics:updated', handler)
    return () => ipcRenderer.removeListener('diagnostics:updated', handler)
  },

  // 批量并行合并
  batchMergeVideos: (tasks: Array<{ taskId: string; filePaths: string[]; outputPath: string; folderName: string }>, concurrency?: number) =>
    invokeApi('video:batchMerge', tasks, concurrency),

  // 获取当前进度（轮询方式，更可靠）
  getProgress: () => invokeApi('progress:get'),
  getBatchProgress: () => invokeApi('progress:getBatch'),

  // 手机控制面板
  getControlUrl: () => invokeApi('control:getUrl'),
  getLocalIP: () => invokeApi('control:getIP'),
  toggleControlServer: (enabled: boolean, port?: number) => invokeApi('control:toggle', enabled, port),
  getNetworkInfo: () => invokeApi('network:getInfo'),

  // 已合并文件（投稿页）
  getMergedFiles: () => invokeApi('mergedFiles:get'),
  uploadMergedFiles: (filePaths: string[]) => invokeApi('mergedFiles:upload', filePaths),

  // CDP 投稿（唯一投稿引擎）
  biliUploadByCdp: (filePaths: string[]) => invokeApi('bili:uploadByCdp', filePaths),
  /** 监听 CDP 投稿日志（主进程实时转发） */
  onBiliLog: (callback: (msg: string) => void) => {
    const handler = (_e: unknown, msg: string) => callback(msg)
    ipcRenderer.on('bili:log', handler)
    return () => ipcRenderer.removeListener('bili:log', handler)
  },

  // 清理文件面板
  listAllFiles: () => invokeApi('files:listAll'),
  deleteFiles: (paths: string[]) => invokeApi('files:delete', paths),

  // 后台运行
  minimizeToTray: () => invokeApi('window:minimizeToTray'),
  restoreFromTray: () => invokeApi('window:restoreFromTray'),
  forceQuit: () => invokeApi('app:forceQuit'),

  // 配置变更监听（手机端操作后同步）——包装回调，不向渲染层透传原始 IpcRendererEvent
  onConfigUpdated: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on('config:updated', listener)
    return () => ipcRenderer.removeListener('config:updated', listener)
  },

  // 文件变更监听（手机端删除文件后同步刷新列表）
  onFilesChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on('files:changed', listener)
    return () => ipcRenderer.removeListener('files:changed', listener)
  },

  // 设置原生主题（影响窗口标题栏颜色）
  setNativeTheme: (darkMode: boolean) => invokeApi('theme:set', darkMode)
}

// 只暴露受控的 window.api；彻底移除未使用的 window.electron（任意 IPC/process.env）与非隔离回退分支
try {
  contextBridge.exposeInMainWorld('api', api)
} catch (error) {
  console.error('[preload] 暴露 api 失败:', error)
}
