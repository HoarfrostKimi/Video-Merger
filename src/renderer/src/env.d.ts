/// <reference types="vite/client" />

interface DiagnosticSummary {
  date: string
  total: number
  errors: number
  hangs: number
  latestAt: number | null
  latestMessage: string
  latestKind: string
  reportPath: string
}

interface DiagnosticReport {
  date: string
  path: string
  markdown: string
  summary: DiagnosticSummary
}

interface RecordingConsoleStatus {
  state: 'starting' | 'ready' | 'error'
  url: string
  port: number
  engineOnline: boolean
  message: string
}

type RecordingApiMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

interface RecordingApiResult {
  ok: boolean
  status: number
  data?: unknown
  error?: string
}

interface LiveDanmakuMessage {
  roomId: string
  text: string
  user: string
  ts: number
}

interface Window {
  api: {
    // 配置
    loadConfig: () => Promise<AppConfig>
    saveConfig: (config: Record<string, unknown>) => Promise<void>
    // 文件夹
    selectFolder: (autoSave?: boolean) => Promise<string>
    selectOutputFolder: () => Promise<string>
    openDirectory: (path: string) => Promise<void>
    openExternal: (url: string) => Promise<void>
    // 扫描
    scanFlvFiles: (folderPath: string | string[], maxIntervalHours?: number, outputFolder?: string, _unused?: string, folderPath2?: string, bypassCache?: boolean) => Promise<ScanResult>
    // 视频
    getVideoInfo: (filePath: string) => Promise<VideoInfo>
    mergeVideos: (filePaths: string[], outputPath: string) => Promise<string | undefined>
    convertVideo: (filePath: string, outputPath: string) => Promise<void>
    cancelMergeTask: (taskId: string) => Promise<{ cancelled: boolean }>
    cancelAllMerges: () => Promise<{ cancelled: number }>
    checkFfmpeg: () => Promise<{ ok: boolean }>
    getBiliStatus: () => Promise<{ running: boolean; message: string; startedAt: number }>
    getBuildInfo: () => Promise<{ version: string; commit: string; branch: string; builtAt: string; appVersion: string; electron: string; chrome: string; node: string; packaged: boolean }>
    getRecordingConsoleStatus: () => Promise<RecordingConsoleStatus>
    retryRecordingConsole: () => Promise<RecordingConsoleStatus>
    openRecordingMonitorWall: () => Promise<{ success?: boolean; message?: string }>
    startPlatformLogin: (platform: string) => Promise<{ ok?: boolean }>
    finishPlatformLogin: (platform: string) => Promise<{ ok?: boolean; cookie?: string; missing?: string[]; message?: string }>
    cancelPlatformLogin: (platform: string) => Promise<{ ok?: boolean }>
    openRecordingPlayer: (payload: { videoId: string; baseUrl: string; title?: string; poster?: string }) => Promise<{ success?: boolean; message?: string }>
    mergeRecordingVideo: (videoId: string) => Promise<{ success?: boolean; message?: string; data?: { outputPath?: string } }>
    resizeRecordingPlayer: (size: { width: number; height: number }) => Promise<{ success?: boolean }>
    togglePlayerAlwaysOnTop: () => Promise<{ success?: boolean; alwaysOnTop?: boolean }>
    getRecordingPlayerPayload: () => Promise<{ videoId: string; baseUrl: string; title?: string; poster?: string } | null>
    onRecordingPlayerLoad: (callback: (payload: { videoId: string; baseUrl: string; title?: string; poster?: string }) => void) => () => void
    onRecordingPlayerControl: (callback: (action: string) => void) => () => void
    syncLiveDanmaku: (rooms: Array<{ roomId: string; channelId: string; liveId?: string }>) => Promise<void>
    onLiveDanmaku: (callback: (msg: LiveDanmakuMessage) => void) => () => void
    requestRecordingApi: (payload: { method?: RecordingApiMethod; path: string; body?: unknown }) => Promise<RecordingApiResult>
    /** 订阅录播状态变更推送（主进程监听控制台概览变化/写操作成功后触发）；返回取消订阅函数 */
    onRecordingUpdated: (callback: (event: { type: string; at: number }) => void) => () => void
    exportDiagnostics: () => Promise<{ canceled: boolean; filePath?: string; screenshots?: number }>
    // 每日故障报告 / 首页健康通知
    getDiagnosticSummary: () => Promise<DiagnosticSummary>
    getDiagnosticReport: (date?: string) => Promise<DiagnosticReport>
    exportDiagnosticReport: (date?: string) => Promise<{ canceled: boolean; filePath?: string; date?: string }>
    reportDiagnosticEvent: (payload: { kind: string; message: string; stack?: string; task?: string; durationMs?: number }) => Promise<void>
    onDiagnosticUpdated: (callback: (summary: DiagnosticSummary) => void) => () => void
    // 批量并行合并
    batchMergeVideos: (tasks: Array<{ taskId: string; filePaths: string[]; outputPath: string; folderName: string }>, concurrency?: number) => Promise<Array<{ taskId: string; folderName: string; success: boolean; warning?: string; error?: string; skippedCount?: number }>>
    // 进度（轮询获取）
    getProgress: () => Promise<{ mergeProgress: number; convertProgress: number }>
    getBatchProgress: () => Promise<Record<string, number>>
    // 手机控制面板
    getControlUrl: () => Promise<string>
    getLocalIP: () => Promise<string>
    toggleControlServer: (enabled: boolean, port?: number) => Promise<string>
    getNetworkInfo: () => Promise<{ ip: string; port: number; listening?: boolean }>
    // 已合并文件（投稿页）
    getMergedFiles: () => Promise<Array<{ index: number; name: string; path: string; mtime: number }>>
    uploadMergedFiles: (filePaths: string[]) => Promise<{ success: boolean; message?: string }>
    // CDP 投稿（唯一投稿引擎）
    biliUploadByCdp: (filePaths: string[]) => Promise<BiliBatchResult>
    /** 监听 CDP 投稿日志 */
    onBiliLog: (callback: (msg: string) => void) => () => void
    // 清理文件面板
    listAllFiles: () => Promise<{ segments: CleanupFileItem[]; merged: CleanupFileItem[] }>
    deleteFiles: (paths: string[]) => Promise<{ deleted: number; failed: string[] }>
    // 后台运行
    minimizeToTray: () => Promise<void>
    restoreFromTray: () => Promise<void>
    forceQuit: () => Promise<void>
    // 配置变更监听
    onConfigUpdated: (callback: () => void) => () => void
    // 文件变更监听（手机端删除文件后同步刷新）
    onFilesChanged: (callback: () => void) => () => void
    // 设置原生主题
    setNativeTheme: (darkMode: boolean) => Promise<void>
  }
}

interface AppConfig {
  inputFolder?: string
  inputFolder2?: string
  inputFolders?: string[]
  outputFolder?: string
  darkMode?: boolean
  concurrency?: number
  maxIntervalHours?: number
  /** 合并后是否自动投稿（CDP 引擎） */
  autoOpenWebsite?: boolean
  autoOpenFolder?: boolean
  autoCloseApp?: boolean
  runInBackground?: boolean
  controlEnabled?: boolean
  controlPort?: number
  controlPassword?: string
  hiddenFolderKeys?: string[]
  /** 自动清理：定时把 N 天前的录制片段与合并产物移至回收站（默认关闭，需显式开启） */
  autoCleanEnabled?: boolean
  /** 自动清理保留天数（默认 7 天） */
  autoCleanDays?: number
  /** 录完自动合并：每场录制结束并稳定后自动合并为 MP4（默认开启） */
  autoMergeAfterRecord?: boolean
  /** 定时自动合并：到点自动扫描并合并所有待合并分组（默认关闭） */
  autoMergeEnabled?: boolean
  /** 定时自动合并时间，格式 HH:mm（24 小时制） */
  autoMergeTime?: string
  /** 定时合并完成后自动投稿（CDP 引擎） */
  autoMergeUpload?: boolean
  /** 投稿可见范围，默认「仅自己可见」 */
  uploadVisibility?: string
  /** CDP 方案：浏览器可执行文件（留空自动探测 Chrome → Edge） */
  biliBrowserPath?: string
  /** CDP 方案：浏览器用户数据目录（留空用独立目录，不与日常浏览器冲突） */
  biliProfileDir?: string
  /** CDP 方案：远程调试端口，默认 9333 */
  biliDebugPort?: number
}

/** CDP 投稿单个任务结果 */
interface BiliTaskResult {
  path: string
  name: string
  title: string
  ok: boolean
  submitted: boolean
  steps: Array<{ step: string; ok: boolean; detail?: string; error?: string }>
  error?: string
  screenshots: string[]
}

/** CDP 投稿批次结果 */
interface BiliBatchResult {
  ok: boolean
  total: number
  succeeded: number
  failed: number
  results: BiliTaskResult[]
}

interface FlvFile {
  name: string
  path: string
  size: number
  modifiedAt: string
}

/** 一个直播分组（按日期+标题分组） */
interface FolderGroup {
  key: string
  folderName: string
  folderPath: string
  fileCount: number
  totalSize: number
  files: FlvFile[]
  date: string
  title: string
  lastTimestamp: number
  startTimestamp: number
}

/** 清理文件面板中的单个文件项 */
interface CleanupFileItem {
  path: string
  name: string
  size: number
  mtime: number
  date: string
  title: string
  /** 该场直播开始时间戳（从文件名解析） */
  timestamp?: number
  /** 场次标识：同一场直播（含跨天、标题回切）的所有分段文件相同 */
  sessionKey?: string
}

/** 扫描返回结果 */
interface ScanResult {
  rootPath: string
  folders: FolderGroup[]
}

interface VideoInfo {
  duration: number
  codec: string
  width: number
  height: number
}
