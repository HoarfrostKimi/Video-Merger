import { app, shell, BrowserWindow, ipcMain, dialog, Menu, Tray, nativeImage, NativeImage, nativeTheme, screen, powerMonitor, powerSaveBlocker, globalShortcut } from 'electron'
import { join, basename } from 'path'
import { existsSync, writeFileSync, appendFileSync, readFileSync } from 'fs'
import { readdir, stat } from 'fs/promises'
import { freemem } from 'os'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import appIconPath from '../../resources/icon.png?asset'
import winTaskbarIcon24 from '../../resources/win-taskbar-24.png?asset'
import winTaskbarIcon30 from '../../resources/win-taskbar-30.png?asset'
import winTaskbarIcon36 from '../../resources/win-taskbar-36.png?asset'
import winTaskbarIcon42 from '../../resources/win-taskbar-42.png?asset'
import winTaskbarIcon48 from '../../resources/win-taskbar-48.png?asset'
import trayIconPath from '../../resources/tray.png?asset'
import trayIconPath125 from '../../resources/tray@1.25x.png?asset'
import trayIconPath15 from '../../resources/tray@1.5x.png?asset'
import trayIconPath2 from '../../resources/tray@2x.png?asset'
import { getVideoInfo, convertToMp4, mergeVideos, cancelMerge, cancelAllMerges, getActiveMergeCount, FFMPEG_PATH, type MergeVideoOutcome } from './ffmpeg'
import { runBiliUpload, resolveCdpOptions, type BatchResult } from './biliUploader'
import { getErrorMessage } from '../shared/errorMessage'
import { genSessionBaseName } from '../shared/naming'
import { normalizeLoginPlatform } from '../shared/platformLogin'
import { startPlatformLogin, finishPlatformLogin, closePlatformLogin, closeAllPlatformLogins } from './platformLogin'
import {
  startControlServer,
  stopControlServer,
  getControlUrl,
  getLocalIP,
  getControlPort,
  setConfigCallbacks,
  refreshConfig,
  setScanCallback,
  updateScanResults,
  setUploadDoneCallback,
  setResetUploadDoneCallback,
  setMarkUploadDoneCallback,
  setCdpUploadCallback,
  setIsMainAppMergingCallback,
  setMergeLockCallbacks,
  applyExcludeFilter,
  clearVideoFileCache,
  clearControlSessions
} from './controlServer'
import * as cleanup from './cleanup'
import { mergeScanGroups, isFullMergeComplete } from './scanUtils'
import { isPathUnderBases, isSafeMp4FileName, isPathEqualOrUnderBases } from './pathUtils'
import { isAllowedHttpUrl } from './httpUtils'
import { sanitizeConfigPatch } from './configUtils'
import { getInputFolders } from '../shared/inputFolders'
import { getIsMerging, setIsMerging } from './mergeState'
import { type AppConfig, loadConfig, saveConfig, invalidateConfigCache, startConfigWatcher, stopConfigWatcher, getConfigPath } from './config'
import { maskRecorderSecrets } from '../shared/recorderConfig'
import { getRecorderSecretsPath, migrateLegacySecretsOnStartup } from './recorderSecrets'
import { registerSystemInfoIpc } from './ipc/systemInfoIpc'
import { DiagnosticsStore, type DiagnosticIncidentInput } from './diagnosticsStore'
import { appendMetricsSample, getMetricsHistoryPath } from './metricsHistory'
import { installMainLogger, installConsoleBridge, flushAppLogs, appendAppLog } from './appLogger'
import { registerDiagnosticsIpc, pushDiagnosticsSummary } from './ipc/diagnosticsIpc'
import { registerLiveDanmakuIpc, disposeLiveDanmaku } from './ipc/liveDanmakuIpc'
import {
  startRecordingConsole,
  restartRecordingConsole,
  getRecordingConsoleStatus,
  stopRecordingConsole,
  requestRecordingApi,
  notifyRecorderConfigChanged,
  getRecordingConsoleOrigin,
  subscribeRecordingUpdates,
  type RecordingApiRequest,
} from './recordingService'
import { performScan, isVideoFile, stripVideoExtension, clearScanCache } from './scan'
import { startAutoMergeTimer, stopAutoMergeTimer } from './autoMerge'
import { createRecorderBackup } from './recorderBackup'
import { createDaemonMergeImporter } from './daemonMergeSync'
import { showSystemNotification } from './notifier'
import {
  startAutoMergeCompletedTimer,
  stopAutoMergeCompletedTimer,
  type MergeCandidate
} from './autoMergeCompleted'
import { PASSWORD_MASK } from './authUtils'
import * as mergedFiles from './mergedFiles'
import {
  parseSessionFromFilePaths,
  upsertMergedSessions,
  removeMergedSessionsByGroup,
  removeMergedSessionsForDeletedMp4,
  parseMergedFileName
} from './mergedFiles'

let mainWindow: BrowserWindow | null = null
let monitorWallWindow: BrowserWindow | null = null // 监控室独立窗口（单例）
let playerWindow: BrowserWindow | null = null // 录像独立播放器窗口（单例）
let lastPlayerPayload: RecordingPlayerPayload | null = null
let confirmedTaskQuit = false // 已确认过“带任务退出”，before-quit / window-all-closed 不再二次询问

function hasRunningTasks(): boolean {
  return getIsMerging() || getActiveMergeCount() > 0 || cdpUploadRunning
}

/** 任务栏进度条：percent 为 0-100（0/100 或非法值清除进度） */
function setTaskbarProgress(percent: number): void {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return
    const value = Number.isFinite(percent) && percent > 0 && percent < 100 ? percent / 100 : -1
    mainWindow.setProgressBar(value)
  } catch {
    /* 某些桌面环境不支持任务栏进度，忽略 */
  }
}

/** 手动退出前询问如何处理正在跑的合并/投稿任务（自动 close 设置后的 forceQuit 直接退出） */
function confirmQuitIfBusy(): boolean {
  if (hasRunningTasks() && !confirmedTaskQuit) {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
    const opts = {
      type: 'warning' as const,
      title: '任务正在进行',
      message: '当前有合并或投稿任务正在进行。',
      detail: '退出将终止本进程内正在进行的 ffmpeg 任务；选择“后台继续”则最小化到托盘继续运行。',
      buttons: ['后台继续运行', '退出并终止任务', '取消'],
      defaultId: 0,
      cancelId: 2
    }
    const choice = win ? dialog.showMessageBoxSync(win, opts) : dialog.showMessageBoxSync(opts)
    if (choice === 2) return false
    if (choice === 0) {
      forceQuit = false
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide()
      createTray()
      return false
    }
  }
  confirmedTaskQuit = true
  forceQuit = true
  return true
}

// 进度存储（渲染进程通过轮询获取，不依赖 contextBridge 的监听器回调）
let mergeProgress = 0
let convertProgress = 0

// 合并互斥锁（防止桌面端和手机端同时合并）：实现见 mergeState.ts，此处 re-export 保持兼容
export { getIsMerging, setIsMerging } from './mergeState'

// 批量合并进度存储：Map<taskId, progress>
const batchMergeProgress = new Map<string, number>()

// 扫描结果缓存：实现见 scan.ts（clearScanCache 供合并/删除/清理后失效）

// ============ 配置管理：实现见 config.ts（读写/缓存/原子写入/文件监听） ============

/** 记录一次成功合并的直播场次（方案 A：精确到某一天某主播的某一场） */
function recordMergedSessionFromPaths(filePaths: string[]): void {
  const session = parseSessionFromFilePaths(filePaths)
  if (!session) return
  const config = loadConfig()
  const sessions = upsertMergedSessions(config.mergedSessions || [], session)
  saveConfig({ mergedSessions: sessions })
  // 合并成功会改变「已合并场次」判定，立即失效扫描缓存，避免旧列表残留
  clearScanCache()
  console.log(
    `[recordMergedSession] 记录已合并场次: ${session.date} ${session.title} ` +
      `${new Date(session.startTs).toLocaleTimeString()} - ${new Date(session.endTs).toLocaleTimeString()}`
  )
}

// ============ 配置文件监听：实现见 config.ts，变更回调在启动处注入 ============

// ============ 窗口创建 ============

let appTray: Tray | null = null
let forceQuit = false // 为 true 时关闭窗口真正退出，否则隐藏到托盘

/**
 * 窗口/任务栏图标：按当前显示缩放取「24 逻辑像素 × 缩放」的精确尺寸位图。
 * Electron 传 PNG 时直接把位图原尺寸做成 HICON，不让系统去缩放 256px 大图；
 * Windows 11 任务栏按 24 逻辑像素绘制（125% 缩放 = 30px），命中对应帧就清晰不发糊。
 */
function resolveWindowIcon(): string {
  if (process.platform !== 'win32') return appIconPath
  const px = Math.round(24 * screen.getPrimaryDisplay().scaleFactor)
  if (px <= 27) return winTaskbarIcon24
  if (px <= 33) return winTaskbarIcon30
  if (px <= 39) return winTaskbarIcon36
  if (px <= 45) return winTaskbarIcon42
  return winTaskbarIcon48
}

/** 系统托盘图标：使用应用图标（蓝底三段播放键），带 100%/125%/150%/200% 四档 DPI 表示 */
function createTrayIcon(): NativeImage {
  const image = nativeImage.createFromPath(trayIconPath)
  image.addRepresentation({ scaleFactor: 1.25, buffer: readFileSync(trayIconPath125) })
  image.addRepresentation({ scaleFactor: 1.5, buffer: readFileSync(trayIconPath15) })
  image.addRepresentation({ scaleFactor: 2, buffer: readFileSync(trayIconPath2) })
  return image
}

/** 创建系统托盘图标 */
function createTray(): void {
  if (appTray) return
  const icon = createTrayIcon()
  appTray = new Tray(icon)
  appTray.setToolTip('视频合并工具')
  updateTrayMenu()
  // 双击托盘图标显示窗口
  appTray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show()
      mainWindow.focus()
    }
  })
}

/** 更新托盘右键菜单 */
function updateTrayMenu(): void {
  if (!appTray) return
  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示窗口',
      click: () => {
        if (mainWindow) {
          mainWindow.show()
          mainWindow.focus()
        }
      }
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        if (confirmQuitIfBusy()) app.quit()
      }
    }
  ])
  appTray.setContextMenu(contextMenu)
}

/** 销毁托盘图标 */
function destroyTray(): void {
  if (appTray) {
    appTray.destroy()
    appTray = null
  }
}

/**
 * 记录主进程侧故障并即时推送给首页健康通知。
 * 诊断存储自身失败会被吞掉，不影响业务主流程。
 */
function reportMainIncident(input: DiagnosticIncidentInput): void {
  try {
    const inc = diagnosticsStore.append(input)
    if (inc) pushDiagnosticsSummary(mainWindow, diagnosticsStore)
  } catch {
    // ignore
  }
}

/** 绑定窗口级健康检测：无响应、渲染进程崩溃、页面加载失败 */
function attachWindowHealth(win: BrowserWindow): void {
  let hangStartedAt = 0
  let hangLogged = false
  let hangTimer: NodeJS.Timeout | null = null

  win.on('unresponsive', () => {
    if (hangStartedAt) return
    hangStartedAt = Date.now()
    hangLogged = false
    hangTimer = setTimeout(() => {
      if (!hangStartedAt || hangLogged) return
      const durationMs = Date.now() - hangStartedAt
      hangLogged = true
      reportMainIncident({
        kind: 'hang',
        source: 'window',
        message: `应用窗口无响应超过 ${Math.max(1, Math.round(durationMs / 1000))} 秒（尚未恢复）`,
        durationMs,
        context: { windowTitle: win.getTitle() },
      })
    }, 5000)
    hangTimer.unref?.()
  })

  win.on('responsive', () => {
    if (!hangStartedAt) return
    const durationMs = Date.now() - hangStartedAt
    if (hangTimer) {
      clearTimeout(hangTimer)
      hangTimer = null
    }
    if (!hangLogged && durationMs >= 500) {
      reportMainIncident({
        kind: 'hang',
        source: 'window',
        message: `应用窗口无响应 ${(durationMs / 1000).toFixed(1)} 秒后恢复`,
        durationMs,
        context: { windowTitle: win.getTitle() },
      })
    }
    hangStartedAt = 0
    hangLogged = false
  })

  win.on('closed', () => {
    if (hangTimer) clearTimeout(hangTimer)
  })

  win.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return
    reportMainIncident({
      kind: 'crash',
      source: 'window',
      message: `渲染进程异常退出（${details.reason}）`,
      context: { reason: details.reason, exitCode: details.exitCode },
    })
  })

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return
    reportMainIncident({
      kind: 'error',
      source: 'window',
      message: `页面加载失败（${errorCode} ${errorDescription}）`,
      context: { errorCode, errorDescription, url: validatedURL },
    })
  })
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 750,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: '视频合并工具',
    icon: resolveWindowIcon(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: false
    }
  })
  attachWindowHealth(mainWindow)

  mainWindow.on('ready-to-show', () => {
    mainWindow!.show()
  })

  // 拦截关闭窗口：有任务先确认；后台运行模式下隐藏到托盘而不是退出（隐藏前确保托盘存在）
  mainWindow.on('close', (e) => {
    if (forceQuit) return
    if (hasRunningTasks() && !confirmedTaskQuit) {
      if (!confirmQuitIfBusy()) {
        e.preventDefault()
      }
      return
    }
    const config = loadConfig()
    if (config.runInBackground) {
      e.preventDefault()
      createTray()
      mainWindow!.hide()
      console.log('[App] 窗口已隐藏到托盘')
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (isAllowedHttpUrl(details.url)) {
      void shell.openExternal(details.url).catch(() => {})
    }
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/** 打开（或聚焦已存在的）监控室独立原生窗口；单例，关闭后清空引用，不影响主窗口 */
function openMonitorWallWindow(): void {
  if (monitorWallWindow && !monitorWallWindow.isDestroyed()) {
    if (monitorWallWindow.isMinimized()) monitorWallWindow.restore()
    monitorWallWindow.show()
    monitorWallWindow.focus()
    return
  }

  monitorWallWindow = new BrowserWindow({
    width: 1366,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    show: false,
    title: '监控室',
    backgroundColor: '#000000',
    icon: resolveWindowIcon(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: false
    }
  })
  attachWindowHealth(monitorWallWindow)

  monitorWallWindow.on('ready-to-show', () => {
    monitorWallWindow!.show()
  })

  monitorWallWindow.on('closed', () => {
    monitorWallWindow = null
  })

  // 监控室页面不产生新窗口：一律拒绝（外链如需打开由主窗口流程处理）
  monitorWallWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  // F11 切换全屏，Esc 退出全屏
  monitorWallWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const win = monitorWallWindow
    if (!win || win.isDestroyed()) return
    if (input.key === 'F11') {
      event.preventDefault()
      win.setFullScreen(!win.isFullScreen())
    } else if (input.key === 'Escape' && win.isFullScreen()) {
      event.preventDefault()
      win.setFullScreen(false)
    }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void monitorWallWindow.loadURL(`${process.env['ELECTRON_RENDERER_URL']}#monitor-wall`)
  } else {
    void monitorWallWindow.loadFile(join(__dirname, '../renderer/index.html'), { hash: 'monitor-wall' })
  }
}

// ============ 录像独立播放器窗口 ============
interface RecordingPlayerPayload {
  videoId: string
  baseUrl: string
  title?: string
  poster?: string
}

function normalizePlayerPayload(raw: unknown): RecordingPlayerPayload | null {
  if (!raw || typeof raw !== 'object') return null
  const p = raw as Record<string, unknown>
  const videoId = typeof p.videoId === 'string' ? p.videoId.trim() : ''
  const baseUrl = typeof p.baseUrl === 'string' ? p.baseUrl.trim() : ''
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(videoId)) return null
  // 只接受当前已就绪录播服务的回环地址，拒绝任意外部 URL
  if (!baseUrl || baseUrl !== getRecordingConsoleOrigin()) return null
  return {
    videoId,
    baseUrl,
    title: typeof p.title === 'string' ? p.title.slice(0, 200) : '',
    poster: typeof p.poster === 'string' ? p.poster.slice(0, 512) : '',
  }
}

function openRecordingPlayerWindow(payload: RecordingPlayerPayload): void {
  lastPlayerPayload = payload
  if (playerWindow && !playerWindow.isDestroyed()) {
    if (playerWindow.isMinimized()) playerWindow.restore()
    playerWindow.show()
    playerWindow.focus()
    playerWindow.webContents.send('recording-player:load', payload)
    return
  }

  playerWindow = new BrowserWindow({
    width: 1280,
    height: 760,
    minWidth: 320,
    minHeight: 240,
    show: false,
    title: payload.title || '录像独立播放器',
    backgroundColor: '#080b12',
    icon: resolveWindowIcon(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: false
    }
  })
  attachWindowHealth(playerWindow)

  playerWindow.on('ready-to-show', () => {
    if (!playerWindow || playerWindow.isDestroyed()) return
    playerWindow.show()
    playerWindow.webContents.send('recording-player:load', lastPlayerPayload)
  })
  playerWindow.on('closed', () => { playerWindow = null })
  playerWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  playerWindow.webContents.on('before-input-event', (event, input) => {
    const win = playerWindow
    if (input.type !== 'keyDown' || !win || win.isDestroyed()) return
    if (input.key === 'F11') {
      event.preventDefault()
      win.setFullScreen(!win.isFullScreen())
    } else if (input.key === 'F9') {
      event.preventDefault()
      win.setAlwaysOnTop(!win.isAlwaysOnTop())
    } else if (input.key === 'Escape' && win.isFullScreen()) {
      event.preventDefault()
      win.setFullScreen(false)
    }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void playerWindow.loadURL(`${process.env['ELECTRON_RENDERER_URL']}#recording-player`)
  } else {
    void playerWindow.loadFile(join(__dirname, '../renderer/index.html'), { hash: 'recording-player' })
  }
}

/** 全局媒体键：播放器窗口打开时统一转发给独立播放器，未打开时按快捷键可唤起 */
function registerMediaGlobalShortcuts(): void {
  const send = (action: string): void => {
    if (playerWindow && !playerWindow.isDestroyed()) {
      playerWindow.webContents.send('recording-player:control', action)
    }
  }
  const bindings: Array<[string, string]> = [
    ['MediaPlayPause', 'play-pause'],
    ['MediaTrackNext', 'seek-forward'],
    ['MediaTrackPrevious', 'seek-backward'],
    ['MediaStop', 'stop'],
    ['CmdOrCtrl+Alt+P', 'open-player'],
  ]
  for (const [accelerator, action] of bindings) {
    try {
      globalShortcut.register(accelerator, () => {
        if (action === 'open-player') {
          if (lastPlayerPayload) openRecordingPlayerWindow(lastPlayerPayload)
          return
        }
        send(action)
      })
    } catch {
      /* 部分系统媒体键被占用时静默跳过，不影响应用内快捷键 */
    }
  }
}

// ============ IPC 处理 ============

// 加载配置（应用启动时调用；控制密码只回传 *** 占位，不回传明文或哈希）
ipcMain.handle('config:load', async () => {
  const cfg = loadConfig()
  return {
    success: true,
    data: {
      ...cfg,
      controlPassword: cfg.controlPassword ? PASSWORD_MASK : '',
      // 录播平台 Cookie 只对主进程/引擎可见：回显渲染层一律脱敏为 ***（保存时原样回写=沿用已有密钥）
      ...(cfg.recorder ? { recorder: maskRecorderSecrets(cfg.recorder) } : {})
    }
  }
})

// 保存配置（键白名单 + 类型校验 + 数值钳制；写盘失败真实返回失败；密码在 saveConfig 内哈希）
ipcMain.handle('config:save', async (_event, config: AppConfig) => {
  const patch = sanitizeConfigPatch(config) as AppConfig
  const passwordChanging = typeof patch.controlPassword === 'string' && patch.controlPassword !== PASSWORD_MASK
  const ok = saveConfig(patch)
  if (!ok) return { success: false, message: '配置写入失败（配置损坏或磁盘异常），未保存' }
  if (passwordChanging) clearControlSessions()
  if (patch.runInBackground !== undefined) {
    if (patch.runInBackground) createTray()
    else destroyTray()
  }
  // 同步到控制服务器（排除列表变更时手机端即时生效）
  refreshConfig()
  applyExcludeFilter()
  // 录播/录制目录等配置变更后主动通知后台录制引擎热加载（不阻塞保存响应，失败只记日志）
  void notifyRecorderConfigChanged().catch(() => {})
  return { success: true }
})

// 1. 选择文件夹（autoSave=false 供选择“额外扫描目录”等场景，不覆盖主输入目录）
ipcMain.handle('dialog:selectFolder', async (_event, autoSave: boolean = true) => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory']
  })
  if (result.canceled || result.filePaths.length === 0) {
    return { success: false, message: '未选择文件夹' }
  }
  const folder = result.filePaths[0]
  if (autoSave !== false) saveConfig({ inputFolder: folder })
  return { success: true, data: folder }
})

// 扫描逻辑：实现见 scan.ts（performScan / isVideoFile / stripVideoExtension / clearScanCache）

// IPC 处理器：渲染进程调用扫描
// bypassCache：手动点「扫描」传 true（默认，用户期望立即看到最新结果）；
// files:changed 等事件驱动的刷新传 false，走 10 秒 TTL 缓存，避免事件风暴反复全量遍历。
// 合并/删除/清理等真正改变文件的事件已在主进程 scanCache.clear()，不会读到陈旧数据。
ipcMain.handle('scan:flvFiles', async (_event, folderPath: string | string[], maxIntervalHours: number = 2.5, outputFolder: string = '', _unused?: string, folderPath2?: string, bypassCache: boolean = true) => {
  try {
    const bypass = bypassCache !== false
    const rawDirs = [
      ...(Array.isArray(folderPath) ? folderPath : [folderPath]),
      ...(folderPath2 ? [folderPath2] : [])
    ]
    const dirs = getInputFolders({ inputFolders: rawDirs })
    if (dirs.length === 0) {
      return { success: false, message: '未设置输入目录' }
    }
    let result = await performScan(dirs[0], maxIntervalHours, outputFolder, bypass)
    if (dirs.length > 1) {
      const lists = [result.folders]
      for (const dir of dirs.slice(1)) {
        const scanned = await performScan(dir, maxIntervalHours, outputFolder, bypass)
        lists.push(scanned.folders)
      }
      result = { rootPath: dirs[0], folders: mergeScanGroups(lists) }
    }
    // 同步扫描结果到控制服务器（手机列表与 App 一致，包含排除列表过滤）
    const latestConfig = loadConfig()
    const hiddenKeys = new Set(latestConfig.hiddenFolderKeys || [])
    // 兼容旧排除 key（日期_标题）：新 key 带场次时间，旧 key 仍按日期+标题排除（等于排除当天全部场次）
    const isHidden = (f: { key: string; date: string; title: string }): boolean =>
      hiddenKeys.has(f.key) || hiddenKeys.has(`${f.date}_${f.title}`)
    const filteredForControl = result.folders.filter((f) => !isHidden(f))
    updateScanResults(filteredForControl)
    return { success: true, data: result }
  } catch (error) {
    return { success: false, message: getErrorMessage(error, '扫描失败') }
  }
})

// 7. 打开目录（只允许配置目录及其子目录，且必须是真实存在的目录）
ipcMain.handle('dialog:openDirectory', async (_event, path: unknown) => {
  try {
    if (typeof path !== 'string' || !path.trim()) {
      return { success: false, message: '目录路径不合法' }
    }
    const cfg = loadConfig()
    if (!isPathEqualOrUnderBases(path, [...getInputFolders(cfg), cfg.outputFolder])) {
      return { success: false, message: '只能打开设置的输入/输出目录范围内的文件夹' }
    }
    const st = await stat(path).catch(() => null)
    if (!st || !st.isDirectory()) {
      return { success: false, message: '目标不是有效目录' }
    }
    // Electron shell.openPath 失败时返回非空错误字符串而非 reject
    const errMessage = await shell.openPath(path)
    if (errMessage) return { success: false, message: errMessage }
    return { success: true }
  } catch (error) {
    return { success: false, message: getErrorMessage(error, '打开目录失败') }
  }
})

// 9. 打开外部链接（仅 http/https）
ipcMain.handle('dialog:openExternal', async (_event, url: unknown) => {
  try {
    if (!isAllowedHttpUrl(url)) {
      return { success: false, message: '仅允许打开 http/https 链接' }
    }
    await shell.openExternal(url)
    return { success: true }
  } catch (error) {
    return { success: false, message: getErrorMessage(error, '打开链接失败') }
  }
})

// 3. 选择输出目录
ipcMain.handle('dialog:selectOutputFolder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory']
  })
  if (result.canceled || result.filePaths.length === 0) {
    return { success: false, message: '未选择文件夹' }
  }
  const folder = result.filePaths[0]
  saveConfig({ outputFolder: folder })
  return { success: true, data: folder }
})

// 4. 获取视频信息
ipcMain.handle('video:getInfo', async (_event, filePath: string) => {
  try {
    const info = await getVideoInfo(filePath)
    return { success: true, data: info }
  } catch (error) {
    return { success: false, message: getErrorMessage(error) }
  }
})

// 5. 合并视频
ipcMain.handle('video:merge', async (event, filePaths: string[], outputPath: string) => {
  // 检查是否正在合并（防止与手机端冲突）
  if (getIsMerging()) {
    return { success: false, message: '当前忙碌，请等待合并完成' }
  }
  // 路径校验：输出必须在输出目录内，源文件必须在配置目录内（防越权覆盖/读取任意路径）
  const cfg = loadConfig()
  if (!cfg.outputFolder || !isPathUnderBases(outputPath, [cfg.outputFolder])) {
    return { success: false, message: '输出路径必须位于设置的输出目录内' }
  }
  if (!Array.isArray(filePaths) || filePaths.length === 0 ||
      !filePaths.every((p) => isPathUnderBases(p, [...getInputFolders(cfg), cfg.outputFolder]))) {
    return { success: false, message: '源文件路径不合法（必须位于设置的输入目录内）' }
  }
  setIsMerging(true)

  try {
    mergeProgress = 0
    const outcome: MergeVideoOutcome = await mergeVideos(filePaths, outputPath, (percent) => {
      mergeProgress = percent
      setTaskbarProgress(percent)
    }, `single-${Date.now()}`)
    mergeProgress = 100
    setTaskbarProgress(-1)
    mergedFiles.invalidateCache()
    clearVideoFileCache()
    // 只有全部目标分段都参与合并时才写整场 mergedSessions
    if (isFullMergeComplete(outcome, filePaths.length)) {
      recordMergedSessionFromPaths(filePaths)
    } else {
      clearScanCache()
      console.warn(`[video:merge] 有 ${outcome.skippedFiles.length} 个分段被跳过/剔除，不记整场已合并`)
    }
    return { success: true, data: outcome.warning }
  } catch (error) {
    mergeProgress = 0
    setTaskbarProgress(-1)
    return { success: false, message: getErrorMessage(error) }
  } finally {
    setIsMerging(false)
  }
})

// 10. 批量并行合并视频
interface BatchMergeTask {
  taskId: string
  filePaths: string[]
  outputPath: string
  folderName: string
}

interface BatchMergeResult {
  taskId: string
  folderName: string
  success: boolean
  warning?: string
  error?: string
  skippedCount?: number
}

ipcMain.handle('video:batchMerge', async (_event, tasks: BatchMergeTask[], concurrency: number = 3) => {
  // 检查是否正在合并（防止与手机端冲突）
  if (getIsMerging()) {
    return { success: false, message: '当前忙碌，请等待合并完成' }
  }
  // 路径校验：非法任务直接标记失败，不进入合并队列
  const cfg0 = loadConfig()
  const bases0 = [...getInputFolders(cfg0), cfg0.outputFolder]
  const rejectedTasks: BatchMergeResult[] = []
  const validTasks = (Array.isArray(tasks) ? tasks : []).filter((t) => {
    const ok = t && Array.isArray(t.filePaths) && t.filePaths.length > 0 &&
      t.filePaths.every((p) => isPathUnderBases(p, bases0)) &&
      isPathUnderBases(t.outputPath, [cfg0.outputFolder])
    if (!ok) {
      rejectedTasks.push({ taskId: t?.taskId ?? '', folderName: t?.folderName ?? '', success: false, error: '路径不合法（必须位于设置的输入/输出目录内）' })
    }
    return ok
  })
  if (validTasks.length === 0) {
    return { success: false, message: rejectedTasks[0]?.error || '没有可合并的任务' }
  }
  tasks = validTasks
  setIsMerging(true)

  try {
    // 并发上限限制为 4（即使设置中写了更大值）
    const MAX_CONCURRENCY = 4
    const effectiveConcurrency = Math.min(concurrency, MAX_CONCURRENCY, tasks.length)
    if (effectiveConcurrency < concurrency) {
      console.log(`[batchMerge] 并发数从 ${concurrency} 降低到 ${effectiveConcurrency}（上限 ${MAX_CONCURRENCY}）`)
    }

    // 初始化所有任务的进度为0
    for (const task of tasks) {
      batchMergeProgress.set(task.taskId, 0)
    }

    // 预探测所有任务的首个文件时长（并行加速，批量合并任务无需各自重复探测）
    const probeResults = await Promise.allSettled(
      tasks.map(t => getVideoInfo(t.filePaths[0]).catch(() => ({ duration: 0, codec: '', width: 0, height: 0 })))
    )
    const estimatedDurations: number[] = probeResults.map(r =>
      r.status === 'fulfilled' && r.value ? r.value.duration : 0
    )
    const totalProbeMs = estimatedDurations.reduce((s, d) => s + d, 0)
    console.log(`[batchMerge] 并行预探测完成，共 ${tasks.length} 个任务，预估总时长 ${(totalProbeMs / 60).toFixed(1)} 分钟`)

    const results: BatchMergeResult[] = []
    let currentIndex = 0

    const FREE_MEM_THRESHOLD = 500 * 1024 * 1024 // 500MB

    // 工作函数：从任务队列中取出任务执行
    const worker = async (): Promise<void> => {
      while (currentIndex < tasks.length) {
        const taskIndex = currentIndex++
        const task = tasks[taskIndex]

        // 内存检测：启动新任务前检查可用内存
        if (freemem() < FREE_MEM_THRESHOLD) {
          console.warn('[App] 内存不足，等待当前进行中的合并任务完成')
          // 等待 3 秒后重试检查
          await new Promise((r) => setTimeout(r, 3000))
          if (freemem() < FREE_MEM_THRESHOLD) {
            console.warn('[App] 内存仍然不足，跳过剩余任务')
            results.push({
              taskId: task.taskId,
              folderName: task.folderName,
              success: false,
              error: '内存不足，任务跳过'
            })
            batchMergeProgress.set(task.taskId, -1)
            continue
          }
        }

        try {
          const outcome = await mergeVideos(task.filePaths, task.outputPath, (percent) => {
            batchMergeProgress.set(task.taskId, percent)
          }, task.taskId, estimatedDurations[taskIndex])
          batchMergeProgress.set(task.taskId, 100)
          results.push({
            taskId: task.taskId,
            folderName: task.folderName,
            success: true,
            warning: outcome.warning,
            skippedCount: outcome.skippedFiles.length
          })
        } catch (error) {
          batchMergeProgress.set(task.taskId, -1) // -1 表示失败
          results.push({
            taskId: task.taskId,
            folderName: task.folderName,
            success: false,
            error: getErrorMessage(error)
          })
        }
      }
    }

    // 启动多个 worker 并行执行
    const workers = Array.from({ length: effectiveConcurrency }, () => worker())
    await Promise.all(workers)

    // 清理进度记录
    for (const task of tasks) {
      batchMergeProgress.delete(task.taskId)
    }

    // 仅对没有任何跳过分段的任务记录整场已合并；存在跳过分段只清理缓存不隐藏剩余源文件
    const taskByKey = new Map(tasks.map((t) => [t.taskId, t]))
    let anyMerged = false
    for (const r of results) {
      if (r.success) {
        anyMerged = true
        if ((r.skippedCount ?? 0) === 0) {
          const t = taskByKey.get(r.taskId)
          if (t) recordMergedSessionFromPaths(t.filePaths)
        } else {
          console.warn(`[video:batchMerge] ${r.folderName} 有 ${r.skippedCount} 个分段跳过，不记整场`)
        }
      }
    }
    if (anyMerged) {
      mergedFiles.invalidateCache()
      clearVideoFileCache()
      clearScanCache()
    }

    return { success: true, data: [...results, ...rejectedTasks] }
  } finally {
    setIsMerging(false)
  }
})

// 11. 获取批量合并进度
ipcMain.handle('progress:getBatch', () => {
  const progress: Record<string, number> = {}
  batchMergeProgress.forEach((value, key) => {
    progress[key] = value
  })
  return { success: true, data: progress }
})

// 6. 转换视频
ipcMain.handle('video:convert', async (event, filePath: string, outputPath: string) => {
  // 路径校验：与合并入口一致，防越权覆盖/读取任意路径
  const cfg = loadConfig()
  if (!cfg.outputFolder || !isPathUnderBases(outputPath, [cfg.outputFolder]) ||
      !isPathUnderBases(filePath, [...getInputFolders(cfg), cfg.outputFolder])) {
    return { success: false, message: '路径不合法（必须位于设置的输入/输出目录内）' }
  }
  if (getIsMerging()) {
    return { success: false, message: '当前有合并任务在进行，请完成后再转换（避免输出/磁盘并发冲突）' }
  }
  setIsMerging(true)
  try {
    convertProgress = 0
    await convertToMp4(filePath, outputPath, (percent) => {
      convertProgress = percent
      setTaskbarProgress(percent)
    }, `convert-${Date.now()}`)
    convertProgress = 100
    setTaskbarProgress(-1)
    mergedFiles.invalidateCache()
    clearVideoFileCache()
    return { success: true }
  } catch (error) {
    convertProgress = 0
    setTaskbarProgress(-1)
    return { success: false, message: getErrorMessage(error) }
  } finally {
    setIsMerging(false)
  }
})

// 取消合并/转换任务（接通 ffmpeg.cancelMerge）
ipcMain.handle('merge:cancel', (_event, taskId: unknown) => {
  if (typeof taskId !== 'string' || !taskId) return { success: false, message: '缺少任务 ID' }
  return { success: true, data: { cancelled: cancelMerge(taskId) } }
})

ipcMain.handle('merge:cancelAll', () => {
  const cancelled = cancelAllMerges()
  return { success: true, data: { cancelled } }
})

// 录播状态变更推送：广播到主窗口与监控室等所有窗口（渲染层据此即时刷新，减少轮询）
subscribeRecordingUpdates((event) => {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed()) win.webContents.send('recording:updated', event)
    } catch { /* 窗口已销毁 */ }
  }
})

registerSystemInfoIpc({
  getMainWindow: () => mainWindow,
  getRuntimeStatus: () => ({ isMerging: getIsMerging(), activeMerges: getActiveMergeCount(), cdpUploadRunning, cdpStatusText })
})

// 8. 获取当前进度（渲染进程轮询调用）
ipcMain.handle('progress:get', () => {
  return { mergeProgress, convertProgress }
})

registerLiveDanmakuIpc()

// 16. 获取手机控制地址
ipcMain.handle('control:getUrl', () => {
  const url = getControlUrl()
  return { success: true, data: url }
})

// 17. 获取本机局域网 IP
ipcMain.handle('control:getIP', () => {
  return { success: true, data: getLocalIP() }
})

// 18. 启动/停止控制服务器
ipcMain.handle('control:toggle', async (_event, enabled: boolean, port?: number) => {
  try {
    if (enabled) {
      const url = await startControlServer(port || 9820)
      return { success: true, data: url }
    } else {
      stopControlServer()
      return { success: true, data: '' }
    }
  } catch (e: unknown) {
    return { success: false, message: String(e) }
  }
})

// 18b. 获取局域网 IP 和端口（供桌面端显示）
ipcMain.handle('network:getInfo', () => {
  const listening = !!getControlUrl()
  return { success: true, data: { ip: getLocalIP(), port: getControlPort(), listening } }
})

// 19. 最小化到托盘（后台运行）
ipcMain.handle('window:minimizeToTray', () => {
  if (mainWindow) {
    mainWindow.hide()
    // 确保托盘图标存在
    createTray()
  }
  return { success: true }
})

// 20. 从托盘恢复窗口
ipcMain.handle('window:restoreFromTray', () => {
  if (mainWindow) {
    mainWindow.show()
    mainWindow.focus()
  }
  return { success: true }
})

// 21. 真正退出应用
ipcMain.handle('app:forceQuit', () => {
  confirmedTaskQuit = true
  forceQuit = true
  app.quit()
  return { success: true }
})

// 22. 设置原生主题（影响窗口标题栏颜色）
ipcMain.handle('theme:set', async (_event, darkMode: boolean) => {
  nativeTheme.themeSource = darkMode ? 'dark' : 'light'
  return { success: true }
})

// 22. 获取已合并文件列表（投稿页使用，扫描输出文件夹）
ipcMain.handle('mergedFiles:get', async () => {
  const config = loadConfig()
  // 用户显式拉取投稿列表时绕过 12 秒缓存，立即看到刚合并/删除后的文件
  mergedFiles.invalidateCache()
  const files = await mergedFiles.scanFolderAsync(config.outputFolder || '')
  return { success: true, data: files }
})

// 22b. 删除分组：只删除该分组的分段源文件（移至回收站），不碰已合并的 MP4
//      投稿列表里的合并 MP4 由「删除投稿 MP4」入口单独管理（只删 MP4）
ipcMain.handle('segments:delete', async (_event, groups: Array<{ key: string; folderName: string; date: string; title: string; files: Array<{ path: string }> }>) => {
  try {
    if (!groups || groups.length === 0) {
      return { success: false, message: '未指定要删除的分组' }
    }

    let totalSegmentsDeleted = 0
    const deletedGroups: string[] = []
    // 路径白名单：只允许删除配置目录内的文件（与 files:delete 同一套校验）
    const cfg0 = loadConfig()
    const allowedBases = [...getInputFolders(cfg0), cfg0.outputFolder]

    for (const group of groups) {
      // 1. 删除该分组的分段源文件（按前端传入的精确路径逐个删，不按文件名猜）
      for (const file of group.files) {
        if (!isPathUnderBases(file.path, allowedBases)) {
          console.warn('[delete] 跳过越界路径:', file.path)
          continue
        }
        try {
          if (existsSync(file.path)) {
            await shell.trashItem(file.path)
            totalSegmentsDeleted++
          }
        } catch (e) {
          console.warn('[delete] 分段文件移至回收站失败:', file.path, e)
        }
      }

      deletedGroups.push(group.folderName)

      // 2. 清理该场次的已合并记录（按时间区间精确清理，保留同一天其他场次）
      const session = parseSessionFromFilePaths(group.files.map((f) => f.path))
      if (session) {
        const cfg = loadConfig()
        const sessions = removeMergedSessionsByGroup(
          cfg.mergedSessions || [],
          session.date,
          session.title,
          session.startTs,
          session.endTs
        )
        if (sessions.length !== (cfg.mergedSessions || []).length) {
          saveConfig({ mergedSessions: sessions })
          console.log(`[delete] 清理已合并场次记录: ${session.date} ${session.title}`)
        }
      }
    }

    // 使扫描缓存失效，让列表刷新
    clearScanCache()
    mergedFiles.invalidateCache()
    clearVideoFileCache()

    console.log(`[delete] 已删除 ${deletedGroups.length} 个分组，分段源文件 ${totalSegmentsDeleted} 个`)
    return {
      success: true,
      data: { groupCount: deletedGroups.length, segmentCount: totalSegmentsDeleted, mp4Count: 0, deletedGroups }
    }
  } catch (error) {
    console.error('[delete] 删除分组失败:', error)
    return { success: false, message: getErrorMessage(error, '删除失败') }
  }
})

// 23. 删除已合并 MP4 文件本身（移至回收站；渲染层默认不暴露桥，保留严格纵深校验）
ipcMain.handle('mergedFiles:delete', async (_event, fileName: unknown) => {
  try {
    if (!isSafeMp4FileName(fileName)) {
      return { success: false, message: '只能删除合法的 .mp4 文件名' }
    }
    const config = loadConfig()
    const outputFolder = config.outputFolder || ''

    // 安全校验：必须在输出目录内（isPathUnderBases 排除目录本身），防 '' / '.' / '..' 删目录
    const safeName = basename(fileName)
    const mp4Path = join(outputFolder, safeName)
    if (!outputFolder || !isPathUnderBases(mp4Path, [outputFolder])) {
      return { success: false, message: '目标路径不合法' }
    }
    if (!existsSync(mp4Path)) {
      return { success: false, message: '文件不存在' }
    }
    const targetStat = await stat(mp4Path).catch(() => null)
    if (!targetStat || !targetStat.isFile()) {
      return { success: false, message: '目标不是文件' }
    }

    // 删除投稿 MP4：只删 MP4 文件本身（移至回收站），不动分段源文件
    // 分段源文件由「删除分组」入口管理，两个入口职责分离，互不误删
    await shell.trashItem(mp4Path)

    mergedFiles.invalidateCache()
    clearScanCache()
    clearVideoFileCache()
    // 清理对应的场次记录：分段源文件仍在，重新扫描后该场次会重新出现在分组里，可再次合并；
    // 同一天其他场次若还有合并 MP4，保留其记录（新格式按场次精确清理，旧格式由 legacy 兜底隐藏）
    {
      const cfg = loadConfig()
      const sessions = removeMergedSessionsForDeletedMp4(cfg.mergedSessions || [], safeName)
      if (sessions.length !== (cfg.mergedSessions || []).length) {
        saveConfig({ mergedSessions: sessions })
        console.log(`[delete] 清理已合并场次记录: ${safeName}`)
      }
    }
    console.log(`[delete] 已删除合并 MP4: ${fileName}`)
    return { success: true, data: { segmentCount: 0 } }
  } catch (error) {
    console.error('[delete] 删除失败:', error)
    return { success: false, message: getErrorMessage(error, '删除失败') }
  }
})

// 24. 已移除：投稿列表现在是输出文件夹的实时扫描，不支持从列表移除

// 27. 清理文件面板：列出所有分段源文件 + 所有已合并 MP4（供一键删除）
interface CleanupFileItem {
  path: string
  name: string
  size: number
  mtime: number
  date: string
  title: string
  /** 该场直播开始时间戳（从文件名解析） */
  timestamp?: number
  /** 场次标识：同一场直播（含跨天）的所有分段文件相同 */
  sessionKey?: string
}

ipcMain.handle('files:listAll', async () => {
  const config = loadConfig()
  const inputFolders = getInputFolders(config)
  const outputFolder = config.outputFolder || ''
  const segments: CleanupFileItem[] = []
  const merged: CleanupFileItem[] = []

  const parseSeg = (name: string): { date: string; title: string; timestamp: number } => {
    const noExt = stripVideoExtension(name).replace(/_PART\d+$/i, '')
    const match = noExt.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}-\d{2}-\d{2}-\d{3})\s*(.+)$/)
    if (match) {
      const t = match[2].split('-')
      const timestamp = new Date(`${match[1]}T${t[0]}:${t[1]}:${t[2]}`).getTime()
      return { date: match[1], title: match[3].trim() || '未命名', timestamp: Number.isNaN(timestamp) ? 0 : timestamp }
    }
    return { date: '未知日期', title: noExt.trim() || '未命名', timestamp: 0 }
  }

  // 异步收集路径 + 并发池 stat：原实现 readdirSync/statSync 逐项同步 I/O，
  // 分段多时会把主进程（窗口渲染、IPC、手机端 HTTP）整体卡死
  const segPaths: string[] = []
  const walkSegDir = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walkSegDir(full)
      } else if (entry.isFile() && isVideoFile(entry.name)) {
        segPaths.push(full)
      }
    }
  }
  for (const dir of inputFolders) await walkSegDir(dir)

  let segStatIndex = 0
  const segStatWorker = async (): Promise<void> => {
    while (segStatIndex < segPaths.length) {
      const full = segPaths[segStatIndex++]
      try {
        const s = await stat(full)
        const name = basename(full)
        const { date, title, timestamp } = parseSeg(name)
        segments.push({ path: full, name, size: s.size, mtime: s.mtimeMs, date, title, timestamp })
      } catch {
        // 跳过无法访问的条目
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(16, segPaths.length) }, () => segStatWorker())
  )

  if (outputFolder && existsSync(outputFolder)) {
    try {
      // 递归收集（与 performScan 查找已合并 MP4 及清理递归口径一致）
      const walkMerged = async (dir: string): Promise<void> => {
        const entries = await readdir(dir, { withFileTypes: true })
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue
          const full = join(dir, entry.name)
          if (entry.isDirectory()) await walkMerged(full)
          else if (entry.isFile() && entry.name.toLowerCase().endsWith('.mp4')) {
            try {
              const s = await stat(full)
              const { date, title } = parseMergedFileName(entry.name)
              merged.push({ path: full, name: entry.name, size: s.size, mtime: s.mtimeMs, date, title })
            } catch { /* 忽略单个文件读取失败 */ }
          }
        }
      }
      await walkMerged(outputFolder)
    } catch {
      // 输出目录不可读
    }
  }

  // 按场次分组：完整复用 performScan 的分组规则（同标题且间隔 ≤ maxIntervalHours 视为同一场，
  // 支持跨天；间隔过大时回查已有分组，标题回切也能归回同一场）
  {
    const MAX_GAP = (config.maxIntervalHours || 2.5) * 60 * 60 * 1000
    segments.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
    const pad2 = (n: number): string => String(n).padStart(2, '0')
    const makeKey = (seg: CleanupFileItem): string => {
      const d = new Date(seg.timestamp ?? 0)
      return `${seg.date}_${seg.title}_${Number.isNaN(d.getTime()) ? '000000' : pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds())}`
    }
    interface SessionGroup {
      key: string
      title: string
      last: number
    }
    let cur: SessionGroup | null = null
    const groups: SessionGroup[] = []
    for (const seg of segments) {
      const ts = seg.timestamp ?? 0
      let owner: SessionGroup
      if (!cur) {
        cur = { key: makeKey(seg), title: seg.title, last: ts }
        owner = cur
      } else if (seg.title === cur.title && ts - cur.last <= MAX_GAP) {
        cur.last = ts
        owner = cur
      } else {
        const matched = groups.find((g) => g.title === seg.title && ts - g.last <= MAX_GAP)
        if (matched) {
          matched.last = ts
          owner = matched
        } else {
          groups.push(cur)
          cur = { key: makeKey(seg), title: seg.title, last: ts }
          owner = cur
        }
      }
      seg.sessionKey = owner.key
    }
  }

  // 分段按 日期倒序 + 标题 + 文件名；合并 MP4 按修改时间倒序
  segments.sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title) || a.name.localeCompare(b.name))
  merged.sort((a, b) => b.mtime - a.mtime)

  console.log(`[files:listAll] 分段源文件 ${segments.length} 个，已合并 MP4 ${merged.length} 个`)
  return { success: true, data: { segments, merged } }
})

// 28. 清理文件：批量将指定文件移至回收站（分段源文件 / 已合并 MP4 均可）
ipcMain.handle('files:delete', async (_event, paths: string[]) => {
  try {
    if (!paths || paths.length === 0) {
      return { success: true, data: { deleted: 0, failed: [] } }
    }

    // 路径白名单：只允许删除输入目录或输出目录下的文件，防止越权删除任意路径
    const cfg0 = loadConfig()
    const allowedBases = [...getInputFolders(cfg0), cfg0.outputFolder]
    const isAllowed = (p: string): boolean => isPathUnderBases(p, allowedBases)
    const validPaths = paths.filter(isAllowed)
    const failed: string[] = paths.filter((p) => !isAllowed(p)).concat(validPaths.filter((p) => !existsSync(p)))

    let deleted = 0
    const deletedPaths: string[] = []
    for (const p of validPaths) {
      try {
        if (existsSync(p)) {
          await shell.trashItem(p)
          deleted++
          deletedPaths.push(p)
        }
      } catch (e) {
        console.warn('[files:delete] 移至回收站失败:', p, e)
        failed.push(p)
      }
    }

    // 清理已合并场次记录：只对成功删除的文件清理（避免删除失败却清除记录）
    const cfg = loadConfig()
    let sessions = cfg.mergedSessions || []
    for (const p of deletedPaths) {
      const name = basename(p)
      if (name.toLowerCase().endsWith('.mp4')) {
        sessions = removeMergedSessionsForDeletedMp4(sessions, name)
      } else {
        const s = parseSessionFromFilePaths([p])
        if (s) sessions = removeMergedSessionsByGroup(sessions, s.date, s.title, s.startTs, s.endTs)
      }
    }
    if (sessions.length !== (cfg.mergedSessions || []).length) {
      saveConfig({ mergedSessions: sessions })
    }

    // 失效所有相关缓存
    clearScanCache()
    mergedFiles.invalidateCache()
    clearVideoFileCache()

    console.log(`[files:delete] 删除 ${deleted} 个文件，失败 ${failed.length} 个`)
    return { success: true, data: { deleted, failed } }
  } catch (error) {
    console.error('[files:delete] 删除失败:', error)
    return { success: false, message: getErrorMessage(error, '删除失败') }
  }
})

// 28b. 自动清理：以「直播场次」为单位，到期分段与合并 MP4 联动移至回收站（默认关闭，需显式开启）
// 实现见 cleanup.ts（含纯函数 selectCleanupTargets，可单测）；此处仅注入依赖。
let cdpUploadPaths: string[] = [] // CDP 投稿中的 MP4 路径（供自动清理的投稿保护）

const cleanupDeps: cleanup.CleanupDeps = {
  loadConfig,
  saveConfig,
  isMerging: getIsMerging,
  getUploadingMp4Paths: () => [...cdpUploadPaths],
  scanMergedFolder: (folder) => mergedFiles.scanFolderAsync(folder, { recursive: true }),
  trashFile: (p) => shell.trashItem(p),
  onFilesChanged: () => {
    clearScanCache()
    mergedFiles.invalidateCache()
    clearVideoFileCache()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('files:changed')
    }
  }
}

// ============ 定时自动合并：实现见 autoMerge.ts ============

// 25. 获取网络信息（已由 18b 注册，不再重复）

// 26. 投稿已合并的文件（统一走原生 CDP，供 IPC 与定时任务共用）
/** 投稿完成信号状态（供手机控制面板 checkDone 轮询） */
let cdpUploadDone = false
const getUploadDone = (): boolean => cdpUploadDone
const resetUploadDone = (): void => { cdpUploadDone = false }
const markUploadDone = (): void => { cdpUploadDone = true }

async function uploadMergedFiles(filePaths: string[]): Promise<{ ok: boolean; error?: string }> {
  resetUploadDone()
  const { ok, error } = await runCdpUpload(filePaths)
  if (ok) {
    markUploadDone()
    console.log('[uploadMergedFiles] CDP 投稿完成')
    return { ok: true }
  }
  const msg = error || 'CDP 投稿未全部成功'
  console.error('[uploadMergedFiles] CDP 投稿未全部成功：', msg)
  return { ok: false, error: msg }
}

/**
 * 跑一次 CDP 投稿（配置解析 + 调用投稿器 + 日志转发）。
 * 供 IPC、手机端 startUploadByPaths 与定时任务共用。
 */
async function runCdpUploadInner(filePaths: string[]): Promise<{ ok: boolean; result?: BatchResult; error?: string }> {
  const cfg = loadConfig()
  const opts = resolveCdpOptions(cfg, app.getPath('userData'))

  const logFile = join(app.getPath('userData'), 'bili-cdp.log')
  try { writeFileSync(logFile, `===== ${new Date().toLocaleString()} 开始投稿（v${__APP_BUILD_INFO__.version}+${__APP_BUILD_INFO__.commit} · 构建 ${__APP_BUILD_INFO__.builtAt}）=====\n`, { flag: 'w' }) } catch { /* ignore */ }
  const logToRenderer = (msg: string) => {
    cdpStatusText = msg.slice(0, 140)
    console.log('[BiliCDP]', msg)
    // 落盘：弹窗遮挡或窗口关闭后仍能拿到完整报错，不必靠截图
    try {
      appendFileSync(logFile, `${msg}\n`)
    } catch { /* ignore */ }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('bili:log', msg)
    }
  }

  try {
    logToRenderer(`可见范围: ${opts.visibility}`)
    logToRenderer(`浏览器 profile: ${opts.userDataDir}`)
    const result = await runBiliUpload(filePaths, {
      visibility: opts.visibility,
      browserPath: opts.browserPath,
      userDataDir: opts.userDataDir,
      profileDirectory: opts.profileDirectory,
      debugPort: opts.debugPort,
      appUserDataRoot: app.getPath('userData'),
      screenshotDir: join(app.getPath('userData'), 'bili-cdp-logs'),
    }, logToRenderer)
    const errorSummary = result.ok
      ? undefined
      : (result.results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.error || '失败'}`).join('；') || '部分视频投稿失败')
    return { ok: result.ok, result, error: errorSummary }
  } catch (err) {
    const message = (err as Error).message
    logToRenderer(`✗ 投稿失败: ${message}`)
    return { ok: false, error: message }
  }
}

/**
 * CDP 投稿互斥锁。
 *
 * 2026-12-07：用户反馈「投稿一次打开好几个一样的网页，有时 2 个有时 4 个」。
 * 除了浏览器自带落地页 + 旧标签不回收之外，还有一路原因：手动点「立即投稿」、
 * 定时自动合并后的自动投稿、手机端 /api/upload 三条入口都能同时进来，
 * 每进来一次就新开一个投稿标签。
 * 同一时间只允许一轮投稿，后来的请求直接拒绝并说明原因（不静默吞掉）。
 */
let cdpUploadRunning = false
let cdpStatusText = ''
let cdpStartedAt = 0

async function runCdpUpload(filePaths: string[]): Promise<{ ok: boolean; result?: BatchResult; error?: string }> {
  // 路径校验：投稿文件必须位于输出目录内（IPC / 手机端 / 定时任务三条入口共用）
  const cfgGuard = loadConfig()
  if (!cfgGuard.outputFolder || !filePaths.every((p) => isPathUnderBases(p, [cfgGuard.outputFolder]))) {
    return { ok: false, error: '文件路径不合法（必须位于输出目录内）' }
  }
  if (cdpUploadRunning) {
    const message = '已有投稿任务正在进行中，本次请求已忽略（避免同时开多个投稿页）。请等当前投稿结束后再试。'
    console.warn('[BiliCDP]', message)
    try {
      appendFileSync(
        join(app.getPath('userData'), 'bili-cdp.log'),
        `===== ${new Date().toLocaleString()} 忽略重复投稿请求 =====\n${message}\n`,
        { flag: 'a' }
      )
    } catch { /* ignore */ }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('bili:log', `⚠ ${message}`)
    }
    return { ok: false, error: message }
  }

  cdpUploadRunning = true
  cdpStartedAt = Date.now()
  cdpStatusText = '正在启动 CDP 投稿...'
  cdpUploadPaths = filePaths.slice()
  try {
    return await runCdpUploadInner(filePaths)
  } finally {
    cdpUploadRunning = false
    cdpUploadPaths = []
  }
}

/** 渲染层主动触发 CDP 投稿 */
ipcMain.handle('bili:uploadByCdp', async (_event, filePaths: string[]) => {
  if (!filePaths || filePaths.length === 0) {
    return { success: false, message: '未指定文件' }
  }
  const { ok, result, error } = await runCdpUpload(filePaths)
  return { success: ok, data: result, message: error }
})

ipcMain.handle('mergedFiles:upload', async (_event, filePaths: unknown) => {
  if (!Array.isArray(filePaths) || filePaths.length === 0 || !filePaths.every((p) => typeof p === 'string')) {
    return { success: false, message: '未指定文件' }
  }
  try {
    const { ok, error } = await uploadMergedFiles(filePaths as string[])
    return { success: ok, message: error || (ok ? undefined : '投稿未全部成功') }
  } catch (e) {
    return { success: false, message: getErrorMessage(e, '投稿失败') }
  }
})

ipcMain.handle('bili:getStatus', () => {
  return {
    success: true,
    data: { running: cdpUploadRunning, message: cdpStatusText, startedAt: cdpStartedAt }
  }
})

function getRecordingRuntimePaths(): {
  appPath: string
  resourcesPath: string
  packaged: boolean
  userDataDir: string
  appConfigPath: string
  secretsPath: string
  ffmpegPath: string
  bililivePath: string
  mesioPath: string
} {
  // resources/** 会被 asarUnpack 到 app.asar.unpacked/resources，录制专用引擎也放在其中
  const binDir = app.isPackaged
    ? join(process.resourcesPath, 'app.asar.unpacked', 'resources', 'bin')
    : join(app.getAppPath(), 'resources', 'bin')
  return {
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    packaged: app.isPackaged,
    userDataDir: app.getPath('userData'),
    appConfigPath: getConfigPath(),
    secretsPath: getRecorderSecretsPath(app.getPath('userData')),
    ffmpegPath: FFMPEG_PATH,
    bililivePath: join(binDir, 'BililiveRecorder.Cli.exe'),
    mesioPath: join(binDir, 'mesio.exe'),
  }
}

ipcMain.handle('recording:getStatus', async () => {
  try {
    return { success: true, data: await getRecordingConsoleStatus() }
  } catch (e) {
    return { success: false, message: getErrorMessage(e, '读取录播监控状态失败') }
  }
})

ipcMain.handle('recording:retry', async () => {
  try {
    const data = await restartRecordingConsole(getRecordingRuntimePaths(), loadConfig())
    return { success: true, data }
  } catch (e) {
    return { success: false, message: getErrorMessage(e, '重启录播监控失败') }
  }
})

ipcMain.handle('recording:api', async (_event, payload: RecordingApiRequest) => {
  try {
    return { success: true, data: await requestRecordingApi(payload) }
  } catch (e) {
    return { success: false, message: getErrorMessage(e, '调用录播接口失败') }
  }
})

ipcMain.handle('recording:openMonitorWall', async () => {
  try {
    openMonitorWallWindow()
    return { success: true, data: { success: true } }
  } catch (e) {
    return { success: false, message: getErrorMessage(e, '打开监控室失败') }
  }
})

ipcMain.handle('recording:mergeVideo', async (_event, videoId: unknown) => {
  if (typeof videoId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(videoId)) {
    return { success: false, message: '场次标识不合法' }
  }
  try {
    const res = await requestRecordingApi({ path: `/api/videos/${encodeURIComponent(videoId)}/files` })
    if (!res.ok) return { success: false, message: res.error || '读取场次文件失败' }
    const data = res.data as { owner?: string; title?: string; startMs?: number; files?: Array<{ path: string }> } | undefined
    const paths = (data?.files || []).map((f) => f?.path).filter((p): p is string => typeof p === 'string' && !!p)
    if (!paths.length) return { success: false, message: '这个场次没有可合并的文件' }
    const cfg = loadConfig()
    const bases = getInputFolders(cfg)
    if (bases.length && !paths.every((p) => isPathUnderBases(p, bases))) {
      return { success: false, message: '场次文件不在已配置的录制目录内，已拒绝合并' }
    }
    const outDir = cfg.outputFolder
    if (!outDir) return { success: false, message: '请先在设置里配置合并输出目录' }
    const startMs = data?.startMs || Date.now()
    const d = new Date(startMs)
    const pad = (n: number): string => String(n).padStart(2, '0')
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const base = genSessionBaseName({ title: data?.title || data?.owner || '录播', date, startTimestamp: startMs })
    const outputPath = join(outDir, `${base}.mp4`)
    const outcome = await mergeVideos(paths, outputPath, () => { /* 回放页一键合并只回报结果 */ }, `rec-preview-${videoId}`)
    recordMergedSessionFromPaths(paths)
    try { showSystemNotification('录像合并完成', `${base}.mp4`) } catch { /* 通知失败不影响合并 */ }
    return { success: true, data: { outputPath, warning: outcome.warning, usedFiles: outcome.usedFiles } }
  } catch (e) {
    return { success: false, message: getErrorMessage(e, '合并这一场失败') }
  }
})

ipcMain.handle('recording:getPlayerPayload', () => lastPlayerPayload)

// 独立播放器按视频宽高比自动贴合窗口：渲染层给出理想内容尺寸，主进程保持窗口中心并把外框夹进当前显示器工作区
ipcMain.handle('recording:resizePlayer', (_event, raw: unknown) => {
  if (!playerWindow || playerWindow.isDestroyed()) return { success: false }
  const p = (raw && typeof raw === 'object' ? raw : {}) as { width?: unknown; height?: unknown }
  const width = Math.round(Number(p.width))
  const height = Math.round(Number(p.height))
  if (!Number.isFinite(width) || !Number.isFinite(height)) return { success: false }
  const w = Math.min(3840, Math.max(320, width))
  const h = Math.min(2400, Math.max(240, height))
  const old = playerWindow.getBounds()
  const [contentW, contentH] = playerWindow.getContentSize()
  const frameW = Math.max(0, old.width - contentW)
  const frameH = Math.max(0, old.height - contentH)
  const display = screen.getDisplayMatching(old)
  const wa = display.workArea
  const outerW = Math.min(wa.width, w + frameW)
  const outerH = Math.min(wa.height, h + frameH)
  const cx = old.x + old.width / 2
  const cy = old.y + old.height / 2
  const x = Math.max(wa.x, Math.min(wa.x + wa.width - outerW, Math.round(cx - outerW / 2)))
  const y = Math.max(wa.y, Math.min(wa.y + wa.height - outerH, Math.round(cy - outerH / 2)))
  playerWindow.setBounds({ x, y, width: outerW, height: outerH })
  return { success: true, bounds: playerWindow.getBounds() }
})

// 录播平台扫码登录：打开独立登录窗口（独立持久化 partition），登录后读取该平台 Cookie 回填录制设置
ipcMain.handle('recorder:platformLoginStart', async (_event, raw: unknown) => {
  const platform = normalizeLoginPlatform(raw)
  if (!platform) return { success: false, message: '不支持的平台' }
  try {
    return { success: true, data: startPlatformLogin(platform, mainWindow) }
  } catch (e) {
    return { success: false, message: getErrorMessage(e, '打开登录窗口失败') }
  }
})

ipcMain.handle('recorder:platformLoginFinish', async (_event, raw: unknown) => {
  const platform = normalizeLoginPlatform(raw)
  if (!platform) return { success: false, message: '不支持的平台' }
  try {
    return { success: true, data: await finishPlatformLogin(platform) }
  } catch (e) {
    return { success: false, message: getErrorMessage(e, '读取登录 Cookie 失败') }
  }
})

ipcMain.handle('recorder:platformLoginCancel', async (_event, raw: unknown) => {
  const platform = normalizeLoginPlatform(raw)
  if (!platform) return { success: true, data: { ok: true } }
  try {
    closePlatformLogin(platform)
    return { success: true, data: { ok: true } }
  } catch (e) {
    return { success: false, message: getErrorMessage(e, '关闭登录窗口失败') }
  }
})

ipcMain.handle('recording:togglePlayerAlwaysOnTop', () => {
  if (!playerWindow || playerWindow.isDestroyed()) return { success: false, alwaysOnTop: false }
  const next = !playerWindow.isAlwaysOnTop()
  playerWindow.setAlwaysOnTop(next)
  return { success: true, alwaysOnTop: next }
})

ipcMain.handle('recording:openPlayer', async (_event, raw: unknown) => {
  try {
    const payload = normalizePlayerPayload(raw)
    if (!payload) return { success: false, message: '录播服务地址或场次标识不合法' }
    openRecordingPlayerWindow(payload)
    return { success: true, data: { success: true } }
  } catch (e) {
    return { success: false, message: getErrorMessage(e, '打开独立播放器失败') }
  }
})

// 设置用户数据目录（开发模式用项目内目录，打包后用系统默认目录）
if (is.dev) {
  app.setPath('userData', join(__dirname, '../../user-data'))
}

// 单实例锁：拿不到锁立即退出，防止双开抢端口/覆盖 config.json/并发重复合并投稿
if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}
app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
})

// ============ 每日故障报告 / 健康监测 ============
// 放在单实例锁之后初始化：第二个实例直接退出，不会覆盖运行心跳或污染故障记录。
const diagnosticsStore = new DiagnosticsStore(app.getPath('userData'), {
  // 开发模式经常热重启主进程，关闭“异常退出”推断避免误报；安装版完整开启
  detectUncleanExit: !is.dev,
  getMeta: () => ({
    buildInfo: {
      ...__APP_BUILD_INFO__,
      appVersion: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: `${process.platform} ${process.arch}`,
    },
    runtime: {
      isMerging: getIsMerging(),
      activeMerges: getActiveMergeCount(),
      cdpUploadRunning,
      cdpStatusText,
      windowVisible: !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible(),
    },
  }),
})
registerDiagnosticsIpc({ store: diagnosticsStore, getMainWindow: () => mainWindow })
diagnosticsStore.beginSession()

let healthWatchdogTimer: NodeJS.Timeout | null = null
let sessionHeartbeatTimer: NodeJS.Timeout | null = null

/** 主进程事件循环卡顿看门狗 + 30 秒存活心跳（用于发现卡死、异常退出与跨天切报告） */
function startHealthWatchdog(): void {
  let lastTick = Date.now()
  let lastJankLogAt = 0
  healthWatchdogTimer = setInterval(() => {
    const now = Date.now()
    const driftMs = now - lastTick - 2000
    lastTick = now
    if (driftMs >= 3000 && now - lastJankLogAt > 60000) {
      lastJankLogAt = now
      reportMainIncident({
        kind: 'jank',
        source: 'watchdog',
        message: `主进程事件循环阻塞约 ${(driftMs / 1000).toFixed(1)} 秒`,
        durationMs: driftMs,
      })
    }
  }, 2000)
  healthWatchdogTimer.unref?.()

  sessionHeartbeatTimer = setInterval(() => diagnosticsStore.heartbeat(), 30000)
  sessionHeartbeatTimer.unref?.()

  powerMonitor.on('suspend', () => { lastTick = Date.now() })
  powerMonitor.on('resume', () => { lastTick = Date.now() })
}

// 全局未捕获异常处理：既保留控制台输出，也进入每日故障报告，首页可一键复制给 AI
process.on('uncaughtException', (error) => {
  console.error('[App] 未捕获的异常:', error)
  reportMainIncident({
    kind: 'error',
    source: 'main',
    message: error?.message || String(error),
    stack: error?.stack,
    context: { name: error?.name },
  })
})
process.on('unhandledRejection', (reason) => {
  console.error('[App] 未处理的 Promise 拒绝:', reason)
  const err = reason instanceof Error ? reason : null
  reportMainIncident({
    kind: 'unhandled-rejection',
    source: 'main',
    message: err ? err.message : typeof reason === 'string' ? reason : JSON.stringify(reason),
    stack: err?.stack,
  })
})

// 后台维护定时器（备份/防睡眠），退出时清理
let maintenanceTimers: NodeJS.Timeout[] = []
let lastDiskWarnAt = 0
let heartbeatPath: string | null = null
function stopBackgroundMaintenance(): void {
  for (const t of maintenanceTimers) clearTimeout(t)
  maintenanceTimers = []
  // 通知常驻引擎：App 已退出，可由引擎接管后台自动合并
  if (heartbeatPath) {
    try { writeFileSync(heartbeatPath, JSON.stringify({ ts: 0, stopped: true }), 'utf-8') } catch { /* ignore */ }
    heartbeatPath = null
  }
}

// 应用启动
app.whenReady().then(() => {
  // 主进程统一运行日志：尽早把 console 输出镜像到 userData/logs/app-YYYY-MM-DD.log（脱敏、按天/大小轮转）
  const appLogger = installMainLogger({ dir: join(app.getPath('userData'), 'logs') })
  installConsoleBridge(appLogger)
  appLogger.log(
    'info',
    'app',
    `应用启动 v${__APP_BUILD_INFO__.version}+${__APP_BUILD_INFO__.commit}（构建 ${__APP_BUILD_INFO__.builtAt}）`
  )

  // 去掉默认菜单栏
  Menu.setApplicationMenu(null)

  electronApp.setAppUserModelId('com.videomerger.app')
  
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  createWindow()
  startHealthWatchdog()

  // 启动手机控制服务器
  // 旧版本把录播 Cookie 明文放在 config.json / rooms.json：启动时搬到 userData/recorder/secrets.json 并清除原文件
  try {
    const sec = migrateLegacySecretsOnStartup(app.getPath('userData'))
    if (sec.changedConfig) invalidateConfigCache()
    if (sec.platformCookies || sec.roomCookies) {
      appendAppLog('info', 'recorder-engine', `已把 ${sec.platformCookies} 个平台 Cookie 与 ${sec.roomCookies} 个房间 Cookie 移入独立密钥文件 secrets.json`)
    }
  } catch (e) {
    console.warn('[App] 录播 Cookie 迁移失败:', e)
  }
  const config = loadConfig()
  // 托管内置录播控制台与无头录制引擎（引擎独立常驻后台，关闭 App 录制继续）
  void startRecordingConsole(getRecordingRuntimePaths(), loadConfig()).catch((e) => {
    console.error('[App] 录播监控启动失败:', e)
  })
  // 系统媒体键（播放/暂停/快进/快退）与打开独立播放器快捷键
  registerMediaGlobalShortcuts()
  // 根据配置设置原生主题（窗口标题栏颜色跟随深色模式）
  nativeTheme.themeSource = config.darkMode ? 'dark' : 'light'
  setConfigCallbacks(loadConfig, saveConfig, invalidateConfigCache)
  // 设置扫描回调：手机控制面板调用扫描时，使用与主 App 完全相同的扫描逻辑
  setScanCallback(async (folderPath: string, maxIntervalHours: number) => {
    // 强制从磁盘读取最新配置（文件监听器可能漏掉外部编辑，确保手机端始终使用最新配置）
    invalidateConfigCache()
    const latestCfg = loadConfig()
    // 手机端扫描一律绕过缓存：合并后「已合并场次」判定必须立即生效
    const result = await performScan(folderPath, maxIntervalHours, latestCfg.outputFolder || '', true)
    // 返回全量列表（由调用方按排除列表过滤）
    return result.folders
  })
  // 设置投稿完成状态查询/重置/标记回调（手机控制面板用）
  setUploadDoneCallback(getUploadDone)
  setResetUploadDoneCallback(resetUploadDone)
  setMarkUploadDoneCallback(markUploadDone)
  // 设置 CDP 投稿回调（手机端投稿统一走此入口）
  setCdpUploadCallback(async (filePaths: string[]) => {
    const { ok, error } = await runCdpUpload(filePaths)
    return { ok, error }
  })
  // 设置主 App 合并状态检查回调（防止手机端与桌面端同时合并）
  setIsMainAppMergingCallback(getIsMerging)
  setMergeLockCallbacks(getIsMerging, setIsMerging)
  if (config.controlEnabled !== false) {
    startControlServer(config.controlPort || 9820).catch((e) => {
      console.error('[App] 控制服务器启动失败:', e)
    })
  }

  // 启动配置文件监听（手机端修改配置时同步到电脑端）
  startConfigWatcher(() => {
    refreshConfig()
    applyExcludeFilter()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('config:updated')
    }
  })

  // 清理上次崩溃残留的合并临时文件（不受自动清理开关影响，属于垃圾回收）
  void cleanup.cleanupStaleMergeTemps(config.outputFolder)

  // 自动清理：显式开启后按保留天数移至回收站（默认关闭）
  cleanup.startAutoCleanup(cleanupDeps)

  // 定时自动合并：到点扫描并合并昨天场次（支持关机漏跑当天补跑与忙碌重试）
  startAutoMergeTimer({
    recordMergedSessionFromPaths,
    uploadMergedFiles: async (filePaths) => {
      const r = await uploadMergedFiles(filePaths)
      return { fileUrls: filePaths, ok: r.ok, error: r.error }
    },
    saveLastRunDate: (date) => { saveConfig({ autoMergeLastRunDate: date }) }
  })

  // 录完即合：轮询录播服务的已结束场次，自动合并为 MP4（不依赖手动扫描/凌晨定时任务）
  startAutoMergeCompletedTimer({
    fetchCandidates: async (after) => {
      const res = await requestRecordingApi({ method: 'GET', path: `/api/merge-candidates?after=${after}&limit=20` })
      if (!res || !res.ok) return []
      const data = res.data as { candidates?: MergeCandidate[] } | undefined
      return data && Array.isArray(data.candidates) ? data.candidates : []
    },
    mergeFiles: async (filePaths, outputPath) => mergeVideos(filePaths, outputPath, () => { /* 录完即合不对外上报进度 */ }, `rec-${Date.now()}`),
    getConfig: loadConfig,
    recordMergedSession: (filePaths) => {
      recordMergedSessionFromPaths(filePaths)
      try {
        const s = parseSessionFromFilePaths(filePaths)
        showSystemNotification('录制自动合并完成', s ? `${s.title}（${s.date}）` : '已合并为 MP4')
      } catch { /* 通知失败不影响合并 */ }
    },
    statePath: join(app.getPath('userData'), 'auto-merge-after-record.json')
  })

  // 后台维护：录播配置/密钥每日备份 + 录制中阻止系统睡眠
  function startBackgroundMaintenance(): void {
    const backup = createRecorderBackup({ userDataDir: app.getPath('userData') })
    const runBackup = (): void => {
      const res = backup.runBackupOnce()
      if (res.ok && !res.skipped) appendAppLog('info', 'recorder-backup', `已备份录播配置与密钥到 ${res.dir}`)
      else if (!res.ok) appendAppLog('warn', 'recorder-backup', `备份失败：${res.error || '未知错误'}`)
    }
    const backupDelay = setTimeout(runBackup, 8000)
    backupDelay.unref?.()
    const backupTimer = setInterval(runBackup, 6 * 60 * 60 * 1000)
    backupTimer.unref?.()
    maintenanceTimers.push(backupDelay, backupTimer)

    let blockerId: number | null = null
    const refreshPowerBlocker = async (): Promise<void> => {
      let recording = 0
      try {
        const res = await requestRecordingApi({ method: 'GET', path: '/api/overview' })
        if (res && res.ok) {
          const data = res.data as { rooms?: { recording?: number }; disk?: { free?: number; total?: number } | null } | undefined
          recording = Number(data?.rooms?.recording) || 0
          // 磁盘告警系统通知：剩余空间低于录播设置的最小余量阈值时最多每 30 分钟提醒一次
          const diskFree = Number(data?.disk?.free)
          if (Number.isFinite(diskFree) && diskFree > 0 && Date.now() - lastDiskWarnAt > 30 * 60 * 1000) {
            const minGb = Number(loadConfig().recorder?.minFreeDiskGb ?? 5) || 0
            const freeGb = diskFree / 1024 ** 3
            if (minGb > 0 && freeGb < minGb) {
              lastDiskWarnAt = Date.now()
              showSystemNotification('录制磁盘空间不足', `剩余约 ${freeGb.toFixed(1)} GB（阈值 ${minGb} GB），请及时清理或调整保存目录`)
            }
          }
        }
      } catch {
        recording = 0
      }
      if (recording > 0) {
        if (blockerId === null || !powerSaveBlocker.isStarted(blockerId)) {
          blockerId = powerSaveBlocker.start('prevent-app-suspension')
        }
      } else if (blockerId !== null) {
        try { powerSaveBlocker.stop(blockerId) } catch { /* ignore */ }
        blockerId = null
      }
      // 托盘提示顺带显示当前录制路数
      try {
        appTray?.setToolTip(recording > 0 ? `视频合并工具 · 录制中 ${recording} 路` : '视频合并工具')
      } catch { /* ignore */ }
    }
    const powerInitial = setTimeout(() => { void refreshPowerBlocker() }, 15000)
    powerInitial.unref?.()
    const powerTimer = setInterval(() => { void refreshPowerBlocker() }, 20000)
    powerTimer.unref?.()
    maintenanceTimers.push(powerInitial, powerTimer)

    // 录制引擎指标长期趋势：每 60s 采样一次 /api/engine/metrics 并追加到 <userData>/recorder/metrics-history.jsonl；
    // 控制台未就绪 / 引擎未运行 / 写盘失败一律静默跳过，不抛错、不刷日志
    const sampleRecorderMetrics = async (): Promise<void> => {
      try {
        const res = await requestRecordingApi({ method: 'GET', path: '/api/engine/metrics' })
        if (!res || !res.ok) return
        const data = res.data as { metrics?: unknown } | null | undefined
        const metrics = data && typeof data === 'object' ? data.metrics : null
        if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return
        appendMetricsSample(getMetricsHistoryPath(app.getPath('userData')), metrics as Record<string, unknown>)
      } catch {
        // 静默跳过
      }
    }
    const metricsInitial = setTimeout(() => { void sampleRecorderMetrics() }, 15000)
    metricsInitial.unref?.()
    const metricsTimer = setInterval(() => { void sampleRecorderMetrics() }, 60 * 1000)
    metricsTimer.unref?.()
    maintenanceTimers.push(metricsInitial, metricsTimer)

    // App 存活心跳：每 20s 刷新；常驻录制引擎在心跳过期/退出标记后接管后台自动合并（关 App 也能合）
    const hbPath = join(app.getPath('userData'), 'app-heartbeat.json')
    heartbeatPath = hbPath
    const writeHeartbeat = (): void => {
      try { writeFileSync(hbPath, JSON.stringify({ ts: Date.now(), pid: process.pid }), 'utf-8') } catch { /* ignore */ }
    }
    writeHeartbeat()
    const heartbeatTimer = setInterval(writeHeartbeat, 20 * 1000)
    heartbeatTimer.unref?.()
    maintenanceTimers.push(heartbeatTimer)

    // 导入常驻引擎在 App 关闭期间完成的自动合并结果（daemon-merges.jsonl → mergedSessions + 通知）
    const daemonMergeImporter = createDaemonMergeImporter({
      userDataDir: app.getPath('userData'),
      recordMergedSession: (filePaths) => recordMergedSessionFromPaths(filePaths),
      notify: (entry) => {
        const title = entry.title || '已合并为 MP4'
        showSystemNotification('录制自动合并完成（后台）', entry.date ? `${title}（${entry.date}）` : title)
      }
    })
    const syncDaemonMerges = (): void => {
      try {
        const r = daemonMergeImporter.runOnce()
        if (r.imported > 0) appendAppLog('info', 'recorder-merge', `已导入后台自动合并结果 ${r.imported} 条`)
      } catch { /* ignore */ }
    }
    const mergeInitial = setTimeout(syncDaemonMerges, 5000)
    mergeInitial.unref?.()
    const mergeTimer = setInterval(syncDaemonMerges, 20 * 1000)
    mergeTimer.unref?.()
    maintenanceTimers.push(mergeInitial, mergeTimer)
  }

  // 后台维护：录播配置/密钥每日备份 + 录制中阻止系统睡眠
  startBackgroundMaintenance()

  // 后台运行模式：创建托盘图标
  if (config.runInBackground) {
    createTray()
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    } else if (mainWindow) {
      // 从托盘恢复窗口
      mainWindow.show()
      mainWindow.focus()
    }
  })
})

app.on('window-all-closed', () => {
  // 后台运行模式下不退出
  const config = loadConfig()
  if (config.runInBackground && !forceQuit) {
    return
  }
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  forceQuit = true
  // 标记本次为正常退出，避免下次启动误报“异常退出”
  try { diagnosticsStore.endSession() } catch { /* ignore */ }
  if (healthWatchdogTimer) { clearInterval(healthWatchdogTimer); healthWatchdogTimer = null }
  if (sessionHeartbeatTimer) { clearInterval(sessionHeartbeatTimer); sessionHeartbeatTimer = null }
  // 退出前终止仍在跑的 ffmpeg 子进程，避免残留进程继续写临时文件
  try { cancelAllMerges() } catch { /* ignore */ }
  stopControlServer()
  void stopRecordingConsole()
  destroyTray()
  // 退出前销毁监控室独立窗口，避免孤儿窗口阻止进程退出
  if (monitorWallWindow && !monitorWallWindow.isDestroyed()) {
    try { monitorWallWindow.destroy() } catch { /* ignore */ }
  }
  monitorWallWindow = null
  if (playerWindow && !playerWindow.isDestroyed()) {
    try { playerWindow.destroy() } catch { /* ignore */ }
  }
  playerWindow = null
  try { closeAllPlatformLogins() } catch { /* ignore */ }
  try { globalShortcut.unregisterAll() } catch { /* ignore */ }
  // 断开所有直播间弹幕长连接与重连定时器
  try { disposeLiveDanmaku() } catch { /* ignore */ }
  // 停掉所有后台调度与监听，避免退出过程中定时器继续触发 I/O
  stopConfigWatcher()
  cleanup.stopAutoCleanup()
  stopAutoMergeTimer()
  stopAutoMergeCompletedTimer()
  stopBackgroundMaintenance()
  // 把缓冲里的最后几行运行日志写盘
  try { flushAppLogs() } catch { /* ignore */ }
})
