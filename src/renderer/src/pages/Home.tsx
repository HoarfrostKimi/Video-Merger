import { useState, useEffect, useCallback, useRef } from 'react'
import { message, Modal } from 'antd'
import {
  BulbFilled,
  BulbOutlined,
  CheckCircleFilled,
  CloseOutlined,
  CopyOutlined,
  ExclamationCircleFilled,
  RedoOutlined,
  ScanOutlined,
  SettingOutlined,
  SyncOutlined,
  UploadOutlined
} from '@ant-design/icons'
import SettingsDrawer from './SettingsDrawer'
import WorkspaceSidebar from '../components/WorkspaceSidebar'
import HeroConsole from '../components/HeroConsole'
import FolderToolbar from '../components/FolderToolbar'
import MergeTable from '../components/MergeTable'
import SubFileList from '../components/SubFileList'
import HiddenFoldersPanel from '../components/HiddenFoldersPanel'
import MergeActionBar from '../components/MergeActionBar'
import UploadModal from '../components/UploadModal'
import FileCleanupModal from '../components/FileCleanupModal'
import HealthBanner from '../components/HealthBanner'
import RecordingConsoleView from '../components/RecordingConsoleView'
import { formatTime } from '../utils/format'
import { genSessionBaseName, computeHiddenKeysAfterRestore } from '../../../shared/naming'
import { normalizeInputFolders } from '../../../shared/inputFolders'
import { computePostMergePlan } from '../../../shared/postMergePlan'
import {
  buildMergeTasks, findDuplicateOutputTasks, computeTotalProgress, summarizeBatchResults,
  type MergeSummary, type MergeFailureItem,
} from '../utils/mergeTasks'

interface HomeProps {
  darkMode: boolean
  onToggleDarkMode: (value: boolean) => void
}

const SUMMARY_STORAGE_KEY = 'vm_last_merge_summary'

function isHiddenGroup(f: { key: string; date: string; title: string }, hiddenKeys: Set<string>): boolean {
  return hiddenKeys.has(f.key) || hiddenKeys.has(`${f.date}_${f.title}`)
}

function askConfirm(title: string, content: string): Promise<boolean> {
  return new Promise((resolve) => {
    Modal.confirm({
      title,
      content,
      okText: '继续',
      cancelText: '取消',
      onOk: () => resolve(true),
      onCancel: () => resolve(false)
    })
  })
}

function loadCachedSummary(): MergeSummary | null {
  try {
    const raw = sessionStorage.getItem(SUMMARY_STORAGE_KEY)
    return raw ? (JSON.parse(raw) as MergeSummary) : null
  } catch {
    return null
  }
}

function Home({ darkMode, onToggleDarkMode }: HomeProps): JSX.Element {
  const [inputFolders, setInputFolders] = useState<string[]>([])
  const inputFolder = inputFolders[0] || ''
  const inputFolder2 = inputFolders[1] || ''
  const [outputFolder, setOutputFolder] = useState('')
  const [folders, setFolders] = useState<FolderGroup[]>([])
  const [hiddenFolderKeys, setHiddenFolderKeys] = useState<string[]>([])
  const [hiddenFolders, setHiddenFolders] = useState<FolderGroup[]>([])
  const [showHidden, setShowHidden] = useState(false)
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([])
  const [scanning, setScanning] = useState(false)
  const [processing, setProcessing] = useState(false)
  const [progress, setProgress] = useState(0)
  const [statusText, setStatusText] = useState('')
  const [selectedFolder, setSelectedFolder] = useState<FolderGroup | null>(null)
  const [maxIntervalHours, setMaxIntervalHours] = useState(2.5)
  const [concurrency, setConcurrency] = useState(3)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const [batchProgress, setBatchProgress] = useState<Record<string, number>>({})
  const [autoOpenWebsite, setAutoOpenWebsite] = useState(true)
  const [autoOpenFolder, setAutoOpenFolder] = useState(true)
  const [pluginLinkage, setPluginLinkage] = useState(false)
  const [uploadEngine, setUploadEngine] = useState<'extension' | 'cdp'>('extension')
  const [uploadVisibility, setUploadVisibility] = useState('仅自己可见')
  const [autoCloseBrowser, setAutoCloseBrowser] = useState(false)
  const [autoCloseApp, setAutoCloseApp] = useState(true)
  const [runInBackground, setRunInBackground] = useState(false)
  const [controlEnabled, setControlEnabled] = useState(true)
  const [controlPort, setControlPort] = useState(9820)
  const [controlPassword, setControlPassword] = useState('')
  const [autoCleanEnabled, setAutoCleanEnabled] = useState(false)
  const [autoCleanDays, setAutoCleanDays] = useState(7)
  const [autoMergeEnabled, setAutoMergeEnabled] = useState(false)
  const [autoMergeTime, setAutoMergeTime] = useState('03:00')
  const [autoMergeUpload, setAutoMergeUpload] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [workspaceView, setWorkspaceView] = useState<'merge' | 'recording'>('merge')
  const [recordingVisited, setRecordingVisited] = useState(false)
  const handleSelectWorkspaceView = useCallback((view: 'merge' | 'recording') => {
    setWorkspaceView(view)
    // 首次进入才挂载录播 iframe；之后切回工作台只隐藏不卸载，播放器和房间列表不重建。
    if (view === 'recording') setRecordingVisited(true)
  }, [])
  const [mergedFiles, setMergedFiles] = useState<Array<{ index: number; name: string; path: string; mtime: number; size?: number }>>([])
  const [showUploadModal, setShowUploadModal] = useState(false)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [uploadSelectedKeys, setUploadSelectedKeys] = useState<React.Key[]>([])
  const [uploading, setUploading] = useState(false)
  const [uploadElapsed, setUploadElapsed] = useState(0)
  const [uploadDone, setUploadDone] = useState(false)
  const [uploadingFileNames, setUploadingFileNames] = useState<string[]>([])

  const [ffmpegReady, setFfmpegReady] = useState<boolean | null>(null)
  const [cdpRunning, setCdpRunning] = useState(false)
  const [cdpStatusText, setCdpStatusText] = useState('')
  const [cdpElapsed, setCdpElapsed] = useState(0)
  const [lastMergeSummary, setLastMergeSummary] = useState<MergeSummary | null>(loadCachedSummary)

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const pluginPollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const uploadPollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const cdpStatusTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const websiteOpenedRef = useRef(false)
  const folderOpenedRef = useRef(false)
  const isMergingRef = useRef(false)
  const handleScanRef = useRef<(bypassCache?: unknown) => Promise<void>>(async () => {})

  const clearMergeTimer = useCallback(() => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null }
  }, [])

  // 卸载时清理所有定时器（不能在 handleMerge 结束时清插件完成轮询）
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
      if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
      if (uploadPollRef.current) clearInterval(uploadPollRef.current)
      if (cdpStatusTimerRef.current) clearInterval(cdpStatusTimerRef.current)
    }
  }, [])

  // FFmpeg 健康检查（替换静态假标签）
  const refreshFfmpegStatus = useCallback(async () => {
    if (!window.api) return
    setFfmpegReady(null)
    try {
      const r = await window.api.checkFfmpeg()
      setFfmpegReady(!!r.ok)
    } catch {
      setFfmpegReady(false)
    }
  }, [])

  useEffect(() => {
    void refreshFfmpegStatus()
  }, [refreshFfmpegStatus])

  useEffect(() => {
    if (!window.api) return
    ;(async () => {
      let loadedInputFolders: string[] = []
      let loadedOutputFolder = ''
      let loadedHiddenKeys: string[] = []
      let loadedMaxIntervalHours = 2.5
      try {
        const config = await window.api.loadConfig()
        const cfgFolders = Array.isArray(config.inputFolders) && config.inputFolders.length > 0
          ? config.inputFolders
          : [config.inputFolder || '', config.inputFolder2 || '']
        loadedInputFolders = normalizeInputFolders(cfgFolders)
        if (loadedInputFolders.length > 0) setInputFolders(loadedInputFolders)
        if (config.outputFolder) {
          loadedOutputFolder = config.outputFolder
          setOutputFolder(config.outputFolder)
        }
        if (config.maxIntervalHours !== undefined) {
          loadedMaxIntervalHours = config.maxIntervalHours
          setMaxIntervalHours(config.maxIntervalHours)
        }
        if (config.concurrency !== undefined) setConcurrency(config.concurrency)
        if (config.autoOpenWebsite !== undefined) setAutoOpenWebsite(config.autoOpenWebsite)
        if (config.autoOpenFolder !== undefined) setAutoOpenFolder(config.autoOpenFolder)
        if (config.pluginLinkage !== undefined) setPluginLinkage(config.pluginLinkage)
        if (config.uploadEngine !== undefined) setUploadEngine(config.uploadEngine === 'cdp' ? 'cdp' : 'extension')
        if (config.uploadVisibility !== undefined) setUploadVisibility(config.uploadVisibility)
        if (config.autoCloseBrowser !== undefined) setAutoCloseBrowser(config.autoCloseBrowser)
        if (config.autoCloseApp !== undefined) setAutoCloseApp(config.autoCloseApp)
        if (config.runInBackground !== undefined) setRunInBackground(config.runInBackground)
        if (config.controlEnabled !== undefined) setControlEnabled(config.controlEnabled)
        if (config.controlPort !== undefined) setControlPort(config.controlPort)
        if (config.controlPassword !== undefined) setControlPassword(config.controlPassword)
        if (config.autoCleanEnabled !== undefined) setAutoCleanEnabled(config.autoCleanEnabled)
        if (config.autoCleanDays !== undefined) setAutoCleanDays(config.autoCleanDays)
        if (config.autoMergeEnabled !== undefined) setAutoMergeEnabled(config.autoMergeEnabled)
        if (config.autoMergeTime) setAutoMergeTime(config.autoMergeTime)
        if (config.autoMergeUpload !== undefined) setAutoMergeUpload(config.autoMergeUpload)
        if (config.hiddenFolderKeys && Array.isArray(config.hiddenFolderKeys)) {
          loadedHiddenKeys = config.hiddenFolderKeys
          setHiddenFolderKeys(config.hiddenFolderKeys)
        }
      } catch (err) {
        console.warn('加载配置失败:', err)
      }

      try {
        const list = await window.api.getMergedFiles()
        setMergedFiles(list)
      } catch { /* ignore */ }

      // 首扫使用刚加载的 maxIntervalHours（不再硬编码 2.5）
      if (loadedInputFolders.length > 0) {
        try {
          setScanning(true)
          const result: ScanResult = await window.api.scanFlvFiles(
            loadedInputFolders, loadedMaxIntervalHours, loadedOutputFolder || loadedInputFolders[0], undefined, undefined
          )
          const hiddenSet = new Set(loadedHiddenKeys)
          const filtered = result.folders.filter((f) => !isHiddenGroup(f, hiddenSet))
          const hidden = result.folders.filter((f) => isHiddenGroup(f, hiddenSet))
          setFolders(filtered)
          setHiddenFolders(hidden)
          setSelectedRowKeys([])
          setSelectedFolder(null)
          const totalFiles = filtered.reduce((s, g) => s + g.fileCount, 0)
          if (totalFiles > 0) message.success(`自动扫描完成，找到 ${filtered.length} 组待合并，共 ${totalFiles} 个片段`)
        } catch { /* ignore */ } finally {
          setScanning(false)
        }
      }
    })()
  }, [])

  // 手机端/外部改配置后（config:updated 事件已修正频道名）完整同步配置与列表
  useEffect(() => {
    if (!window.api) return
    const unsubscribe = window.api.onConfigUpdated(async () => {
      try {
        const cfg = await window.api!.loadConfig()
        const cfgFolders = Array.isArray(cfg.inputFolders) && cfg.inputFolders.length > 0
          ? cfg.inputFolders
          : [cfg.inputFolder || '', cfg.inputFolder2 || '']
        const nextFolders = normalizeInputFolders(cfgFolders)
        setInputFolders(nextFolders)
        setOutputFolder(cfg.outputFolder || '')
        if (cfg.maxIntervalHours !== undefined) setMaxIntervalHours(cfg.maxIntervalHours)
        if (cfg.concurrency !== undefined) setConcurrency(cfg.concurrency)
        if (cfg.autoOpenWebsite !== undefined) setAutoOpenWebsite(cfg.autoOpenWebsite)
        if (cfg.autoOpenFolder !== undefined) setAutoOpenFolder(cfg.autoOpenFolder)
        if (cfg.pluginLinkage !== undefined) setPluginLinkage(cfg.pluginLinkage)
        if (cfg.uploadEngine !== undefined) setUploadEngine(cfg.uploadEngine === 'cdp' ? 'cdp' : 'extension')
        if (cfg.uploadVisibility !== undefined) setUploadVisibility(cfg.uploadVisibility)
        if (cfg.autoCloseBrowser !== undefined) setAutoCloseBrowser(cfg.autoCloseBrowser)
        if (cfg.autoCloseApp !== undefined) setAutoCloseApp(cfg.autoCloseApp)
        if (cfg.runInBackground !== undefined) setRunInBackground(cfg.runInBackground)
        if (cfg.controlEnabled !== undefined) setControlEnabled(cfg.controlEnabled)
        if (cfg.controlPort !== undefined) setControlPort(cfg.controlPort)
        if (cfg.controlPassword !== undefined) setControlPassword(cfg.controlPassword)
        if (cfg.autoCleanEnabled !== undefined) setAutoCleanEnabled(cfg.autoCleanEnabled)
        if (cfg.autoCleanDays !== undefined) setAutoCleanDays(cfg.autoCleanDays)
        if (cfg.autoMergeEnabled !== undefined) setAutoMergeEnabled(cfg.autoMergeEnabled)
        if (cfg.autoMergeTime) setAutoMergeTime(cfg.autoMergeTime)
        if (cfg.autoMergeUpload !== undefined) setAutoMergeUpload(cfg.autoMergeUpload)
        const hKeys = Array.isArray(cfg.hiddenFolderKeys) ? cfg.hiddenFolderKeys : []
        setHiddenFolderKeys(hKeys)
        const hSet = new Set(hKeys)
        if (nextFolders.length > 0) {
          const result = await window.api!.scanFlvFiles(
            nextFolders, cfg.maxIntervalHours || 2.5, cfg.outputFolder || undefined, undefined, undefined, false
          )
          setFolders(result.folders.filter((f) => !isHiddenGroup(f, hSet)))
          setHiddenFolders(result.folders.filter((f) => isHiddenGroup(f, hSet)))
        }
      } catch (err) {
        console.warn('同步外部配置变更失败:', err)
      }
    })
    return unsubscribe
  }, [])

  const genMergeFileName = useCallback((folder: FolderGroup) => genSessionBaseName(folder), [])

  const resetScanState = useCallback(() => {
    setFolders([]); setHiddenFolders([])
    setShowHidden(false); setSelectedRowKeys([]); setSelectedFolder(null)
  }, [])

  const saveInputFolders = useCallback(async (nextRaw: string[], extraPatch?: Record<string, unknown>): Promise<string[]> => {
    if (!window.api) return inputFolders
    const next = normalizeInputFolders(nextRaw)
    setInputFolders(next)
    await window.api.saveConfig({
      inputFolders: next,
      inputFolder: next[0] || '',
      inputFolder2: next[1] || '',
      ...(extraPatch || {})
    })
    return next
  }, [inputFolders])

  // index === -1 表示添加新目录；否则替换指定位置的目录
  const handleSelectInputFolderAt = useCallback(async (index: number = 0) => {
    if (!window.api) return
    try {
      const folder = await window.api.selectFolder(false)
      if (!folder) return
      const nextRaw = [...inputFolders]
      if (index >= nextRaw.length || index < 0) nextRaw.push(folder)
      else nextRaw[index] = folder
      const next = normalizeInputFolders(nextRaw)
      if (index < 0 && next.length === inputFolders.length) {
        message.info('这个目录已经在扫描列表里了')
        return
      }
      const extraPatch: Record<string, unknown> = {}
      if (index <= 0 && !outputFolder && next[0]) {
        setOutputFolder(next[0])
        extraPatch.outputFolder = next[0]
      }
      await saveInputFolders(next, extraPatch)
      resetScanState()
      folderOpenedRef.current = false
      websiteOpenedRef.current = false
    } catch (err: any) { message.error(err.message || '选择文件夹失败') }
  }, [inputFolders, outputFolder, saveInputFolders, resetScanState])

  const handleAddInputFolder = useCallback(() => { void handleSelectInputFolderAt(-1) }, [handleSelectInputFolderAt])

  const handleRemoveInputFolder = useCallback(async (index: number) => {
    if (!window.api) return
    const next = inputFolders.filter((_, i) => i !== index)
    await saveInputFolders(next)
    resetScanState()
  }, [inputFolders, saveInputFolders, resetScanState])

  const handleOpenInputPath = useCallback(async (path: string) => {
    if (!window.api || !path) return
    try {
      await window.api.openDirectory(path)
    } catch (err: any) {
      message.error(err.message || '打开目录失败')
    }
  }, [])

  const handleSelectOutputFolder = useCallback(async () => {
    if (!window.api) return
    try {
      const folder = await window.api.selectOutputFolder()
      setOutputFolder(folder)
      await window.api.saveConfig({ outputFolder: folder })
      folderOpenedRef.current = false
    } catch (err: any) {
      message.error(err.message || '选择输出文件夹失败')
    }
  }, [])

  const handleScan = useCallback(async (bypassCache?: unknown) => {
    if (!window.api) return
    if (inputFolders.length === 0) {
      message.warning('请先选择输入文件夹')
      return
    }
    setScanning(true)
    try {
      const result: ScanResult = await window.api.scanFlvFiles(
        inputFolders, maxIntervalHours, outputFolder || undefined, undefined, undefined, bypassCache !== false
      )
      const hiddenSet = new Set(hiddenFolderKeys)
      setFolders(result.folders.filter((f) => !isHiddenGroup(f, hiddenSet)))
      setHiddenFolders(result.folders.filter((f) => isHiddenGroup(f, hiddenSet)))
      setSelectedRowKeys([])
      setSelectedFolder(null)
      const visibleGroups = result.folders.filter((f) => !isHiddenGroup(f, hiddenSet))
      const totalFiles = visibleGroups.reduce((s, g) => s + g.fileCount, 0)
      message.success(`扫描完成，找到 ${visibleGroups.length} 组待合并，共 ${totalFiles} 个片段`)
    } catch (err: any) {
      message.error(err.message || '扫描失败')
    } finally {
      setScanning(false)
    }
  }, [inputFolders, hiddenFolderKeys, maxIntervalHours, outputFolder])
  handleScanRef.current = handleScan

  const loadMergedFiles = useCallback(async () => {
    if (!window.api) return
    try {
      const list = await window.api.getMergedFiles()
      setMergedFiles(list)
    } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    if (!window.api) return
    const unsubscribe = window.api.onFilesChanged(() => {
      void handleScanRef.current(false)
      void loadMergedFiles()
    })
    return unsubscribe
  }, [loadMergedFiles])

  // CDP 投稿独立状态跟踪：不弹日志面板、不订阅日志流，仅轮询阶段状态与耗时
  const runCdpTracked = useCallback(async (paths: string[]): Promise<{ ok: boolean; error?: string }> => {
    if (!window.api || paths.length === 0) return { ok: true }
    setCdpRunning(true)
    setCdpElapsed(0)
    setCdpStatusText('正在启动 CDP 投稿...')
    const start = Date.now()
    if (cdpStatusTimerRef.current) clearInterval(cdpStatusTimerRef.current)
    cdpStatusTimerRef.current = setInterval(async () => {
      setCdpElapsed(Math.floor((Date.now() - start) / 1000))
      try {
        const st = await window.api!.getBiliStatus()
        if (st.message) setCdpStatusText(st.message)
      } catch { /* ignore */ }
    }, 1000)
    try {
      await window.api.uploadMergedFiles(paths)
      return { ok: true }
    } catch (err: any) {
      return { ok: false, error: err?.message || 'CDP 投稿未完成' }
    } finally {
      if (cdpStatusTimerRef.current) clearInterval(cdpStatusTimerRef.current)
      cdpStatusTimerRef.current = null
      setCdpRunning(false)
      void loadMergedFiles()
    }
  }, [loadMergedFiles])

  const handleCancelMerge = useCallback(async () => {
    if (!window.api) return
    try {
      const r = await window.api.cancelAllMerges()
      message.info(r.cancelled > 0 ? `已发送取消信号（${r.cancelled} 个 ffmpeg 进程），正在收尾...` : '当前没有可取消的 ffmpeg 进程（投稿任务请在浏览器确认）')
    } catch (err: any) {
      message.error(err?.message || '取消失败')
    }
  }, [])

  const handleMerge = useCallback(async (overrideKeys?: unknown) => {
    if (!window.api) return
    const targetKeys: React.Key[] = Array.isArray(overrideKeys) ? overrideKeys : selectedRowKeys
    if (isMergingRef.current) {
      message.warning('已有合并任务正在进行中')
      return
    }
    if (targetKeys.length === 0) {
      message.warning('请至少选择1个文件夹进行合并')
      return
    }
    if (!outputFolder) {
      message.warning('请先选择输出文件夹')
      return
    }

    isMergingRef.current = true
    setProcessing(true)
    setProgress(0)
    setElapsedSeconds(0)
    setBatchProgress({})

    try {
      // 任务构建放进 try 内：任何异常都由 finally 恢复状态
      const tasks = buildMergeTasks(targetKeys, folders, outputFolder, genMergeFileName)

      // 重名覆盖提示：合并前检查输出目录已有同名文件
      const currentFiles = await window.api.getMergedFiles()
      const dupTasks = findDuplicateOutputTasks(tasks, currentFiles)
      if (dupTasks.length > 0) {
        const ok = await askConfirm(
          `有 ${dupTasks.length} 个同名输出文件已存在`,
          `继续合并将安全替换这 ${dupTasks.length} 个旧文件（不会先删原文件）：${dupTasks.slice(0, 3).map((t) => t.outputPath.split(/[\\/]/).pop()).join('、')}${dupTasks.length > 3 ? ' 等' : ''}。是否继续？`
        )
        if (!ok) return
      }

      timerRef.current = setInterval(async () => {
        setElapsedSeconds((prev) => prev + 1)
        try {
          const p = await window.api!.getBatchProgress()
          setBatchProgress(p)
          const totalProgress = computeTotalProgress(p)
          if (totalProgress !== null) setProgress(totalProgress)
        } catch { /* 轮询失败忽略 */ }
      }, 1000)

      setStatusText(`正在并行合并 ${tasks.length} 个分组（并发数: ${Math.min(4, concurrency)}）`)
      const results = await window.api.batchMergeVideos(tasks, Math.min(4, concurrency))

      const r = summarizeBatchResults(tasks.length, results)
      const { successCount, successKeys, partialCount, failures } = r
      for (const w of r.warnings) message.warning(w)

      setFolders((prev) => prev.filter((f) => !successKeys.includes(f.key)))
      setSelectedRowKeys((prev) => prev.filter((k) => !successKeys.includes(k as string)))
      setProgress(r.progressPercent)
      setStatusText('')

      const summary: MergeSummary = r.summary
      setLastMergeSummary(summary)
      try { sessionStorage.setItem(SUMMARY_STORAGE_KEY, JSON.stringify(summary)) } catch { /* ignore */ }
      loadMergedFiles()

      if (summary.failCount > 0) {
        message.warning(`合并完成：成功 ${successCount} 组，失败 ${failures.length} 组（下方结果区可查看原因/重试）`)
      }

      // 合并完成后自动动作（统一由 computePostMergePlan 决策；会话首次触发仍由 ref 控制）
      if (successCount > 0) {
        try {
          const plan = computePostMergePlan({
            context: 'manual',
            uploadEngine,
            autoOpenFolder,
            outputFolder,
            autoOpenWebsite,
            pluginLinkage,
            autoCloseBrowser,
            autoCloseApp,
            successCount,
          })
          if (plan.openFolder && !folderOpenedRef.current && outputFolder) {
            await window.api.openDirectory(outputFolder)
            folderOpenedRef.current = true
          }
          if (plan.mode !== 'none' && !websiteOpenedRef.current) {
            const successTasks = tasks.filter((t) => successKeys.includes(t.taskId))
            if (plan.mode === 'cdpUpload') {
              const paths = successTasks.map((t) => t.outputPath)
              // 立即结束“合并中”展示，切换为独立 CDP 投稿状态条
              clearMergeTimer()
              setProcessing(false)
              setStatusText('')
              message.info(`开始 CDP 投稿（${paths.length} 个视频），可最小化窗口或黑屏`)
              const cdpRes = await runCdpTracked(paths)
              if (cdpRes.ok) {
                websiteOpenedRef.current = true
                message.success(`CDP 投稿完成（${paths.length} 个文件已提交）`)
                if (plan.closeAppOnDone) await window.api.forceQuit()
              } else {
                message.error(`CDP 投稿失败：${cdpRes.error || '未知错误'}（不会自动关闭 App）`)
              }
            } else if (plan.openWebsite) {
              let fileUrls: string[] = []
              if (plan.passFilesToExtension) {
                fileUrls = await window.api.registerFilesForServe(successTasks.map((t) => t.outputPath))
              }
              const linked = plan.passFilesToExtension && fileUrls.length > 0
              let bilibiliUrl = 'https://member.bilibili.com/platform/upload/video/frame'
              if (fileUrls.length > 0) {
                bilibiliUrl += '?autoFiles=' + fileUrls.map((u) => encodeURIComponent(u)).join(',')
              }

              let prevHwnd = 0
              if (linked && plan.minimizeBrowser) {
                prevHwnd = await window.api.getForegroundWindow()
              }

              await window.api.openExternal(bilibiliUrl)
              websiteOpenedRef.current = true
              if (linked && plan.minimizeBrowser) {
                window.api.minimizeBrowser(prevHwnd)
              }

              if (linked && plan.pollPluginDone) {
                let pollCount = 0
                const maxPoll = 600 // 10 分钟（与 fileServer 10 分钟超时对齐）
                if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
                pluginPollTimerRef.current = setInterval(async () => {
                  pollCount++
                  try {
                    const done = await window.api!.checkUploadDone()
                    if (done) {
                      if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
                      pluginPollTimerRef.current = null
                      if (plan.closeAppOnDone) {
                        await window.api!.forceQuit()
                      }
                    }
                  } catch { /* ignore */ }
                  if (pollCount >= maxPoll) {
                    if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
                    pluginPollTimerRef.current = null
                    message.info('等待插件完成信号超时（10 分钟），已停止自动关闭检测，请手动确认投稿状态')
                  }
                }, 1000)
              }
            }
          }
        } catch (err: any) {
          message.error(`自动打开投稿/上传失败：${err?.message || '未知错误'}`)
        }
      }

      if (failures.length === 0) {
        message.success(`合并完成！共处理 ${successCount} 组${partialCount ? `（其中 ${partialCount} 组有跳过分段，见提示）` : ''}`)
      }
    } catch (err: any) {
      message.error(`批量合并失败: ${err?.message || '未知错误'}`)
    } finally {
      clearMergeTimer()
      isMergingRef.current = false
      setProcessing(false)
    }
  }, [selectedRowKeys, folders, outputFolder, genMergeFileName, concurrency, loadMergedFiles, uploadEngine, autoCloseApp, autoOpenWebsite, autoOpenFolder, pluginLinkage, autoCloseBrowser, clearMergeTimer, runCdpTracked])


  const handleRetryFailed = useCallback(() => {
    if (!lastMergeSummary || lastMergeSummary.failures.length === 0) return
    const keys = lastMergeSummary.failures.map((f) => f.key).filter((k) => folders.some((f) => f.key === k))
    if (keys.length === 0) {
      message.warning('失败分组已不在当前列表中，请先点击「扫描视频」刷新后再重试')
      return
    }
    void handleMerge(keys)
  }, [lastMergeSummary, folders, handleMerge])

  const handleCopyFailureReasons = useCallback(() => {
    if (!lastMergeSummary) return
    const text = lastMergeSummary.failures.map((f) => `${f.folderName}\n  ${f.error}`).join('\n')
    navigator.clipboard.writeText(text || '本轮没有失败项').then(
      () => message.success('已复制失败原因到剪贴板'),
      () => message.error('复制失败（剪贴板权限不可用）')
    )
  }, [lastMergeSummary])

  const handleOpenInputDirectory = useCallback(async () => {
    if (!window.api || !inputFolder) {
      message.warning('请先选择输入目录')
      return
    }
    try {
      await window.api.openDirectory(inputFolder)
    } catch (err: any) {
      message.error(err.message || '打开目录失败')
    }
  }, [inputFolder])

  const handleOpenOutputDirectory = useCallback(async () => {
    if (!window.api || !outputFolder) {
      message.warning('请先选择输出目录')
      return
    }
    try {
      await window.api.openDirectory(outputFolder)
    } catch (err: any) {
      message.error(err.message || '打开目录失败')
    }
  }, [outputFolder])

  const handleHideSelected = useCallback(() => {
    if (selectedRowKeys.length === 0) {
      message.warning('请先选择要排除的分组')
      return
    }
    const toHide = folders.filter((f) => selectedRowKeys.includes(f.key))
    const newKeys = Array.from(new Set([...hiddenFolderKeys, ...toHide.map((f) => f.key)]))
    setHiddenFolderKeys(newKeys)
    setHiddenFolders((prev) => {
      const exist = new Set(prev.map((p) => p.key))
      return [...prev, ...toHide.filter((t) => !exist.has(t.key))]
    })
    setFolders((prev) => prev.filter((f) => !selectedRowKeys.includes(f.key)))
    setSelectedRowKeys([])
    setSelectedFolder(null)
    if (window.api) window.api.saveConfig({ hiddenFolderKeys: newKeys })
    message.success(`已排除 ${toHide.length} 个分组`)
  }, [selectedRowKeys, folders, hiddenFolderKeys])

  const handleRestoreOne = useCallback((key: string) => {
    const folder = hiddenFolders.find((f) => f.key === key)
    if (!folder) return
    // 若存在旧宽 key 只解除目标场次，保留同日其他场次排除
    const newKeys = computeHiddenKeysAfterRestore(hiddenFolderKeys, key, hiddenFolders)
    setHiddenFolderKeys(newKeys)
    setHiddenFolders((prev) => prev.filter((f) => f.key !== key))
    setFolders((prev) => (prev.some((f) => f.key === folder.key) ? prev : [...prev, folder]))
    if (window.api) window.api.saveConfig({ hiddenFolderKeys: newKeys })
    message.success(`已恢复：${folder.folderName}`)
  }, [hiddenFolders, hiddenFolderKeys])

  const handleRestoreAll = useCallback(() => {
    setFolders((prev) => [...prev, ...hiddenFolders.filter((h) => !prev.some((p) => p.key === h.key))])
    setHiddenFolderKeys([])
    setHiddenFolders([])
    setShowHidden(false)
    if (window.api) window.api.saveConfig({ hiddenFolderKeys: [] })
    message.success(`已恢复全部 ${hiddenFolders.length} 个分组`)
  }, [hiddenFolders])

  const handleRowClick = useCallback((record: FolderGroup) => {
    setSelectedFolder(record)
  }, [])

  const handleDeleteUploadFile = useCallback(async (path: string) => {
    if (!window.api) return
    try {
      const r = await window.api.deleteFiles([path])
      if (r.failed.length > 0) message.warning('文件移至回收站失败，可能正在被占用')
      else message.success('已移至回收站')
      await loadMergedFiles()
    } catch (err: any) {
      message.error(err?.message || '删除失败')
    }
  }, [loadMergedFiles])

  // 投稿上传处理
  const handleUpload = useCallback(async (selectedPaths: string[]) => {
    if (!window.api || selectedPaths.length === 0) return

    if (uploadEngine === 'cdp') {
      setShowUploadModal(false)
      message.info(`开始 CDP 投稿（${selectedPaths.length} 个视频），可最小化窗口或黑屏`)
      const r = await runCdpTracked(selectedPaths)
      if (r.ok) message.success('CDP 投稿已完成')
      else message.error(`CDP 投稿失败：${r.error || '未知错误'}`)
      return
    }

    setUploading(true)
    setUploadElapsed(0)
    setUploadDone(false)
    try {
      const names = selectedPaths.map((p) => p.replace(/.*[/\\]/, ''))
      setUploadingFileNames(names)
      await window.api.uploadMergedFiles(selectedPaths)
      const startTime = Date.now()
      let pollCount = 0
      if (uploadPollRef.current) clearInterval(uploadPollRef.current)
      uploadPollRef.current = setInterval(async () => {
        pollCount++
        setUploadElapsed(Math.floor((Date.now() - startTime) / 1000))
        try {
          const done = await window.api!.checkUploadDone()
          if (done) {
            if (uploadPollRef.current) clearInterval(uploadPollRef.current)
            uploadPollRef.current = null
            setUploadDone(true)
            const list = await window.api!.getMergedFiles()
            setMergedFiles(list)
            setUploadSelectedKeys([])
          }
        } catch { /* ignore */ }
        if (pollCount >= 600) {
          // 超时解锁弹窗（不卡在不可关闭的 uploading 状态）
          if (uploadPollRef.current) clearInterval(uploadPollRef.current)
          uploadPollRef.current = null
          setUploading(false)
          message.warning('等待插件完成信号超时（10 分钟），已结束本地等待，请手动确认投稿页面结果')
          loadMergedFiles()
        }
      }, 1000)
    } catch (err: any) {
      message.error(err.message || '投稿失败')
      setUploading(false)
    }
  }, [uploadEngine, runCdpTracked, loadMergedFiles])

  const handleSelectAllKeys = useCallback((keys: React.Key[]) => setSelectedRowKeys(keys), [])
  const handleClearSelection = useCallback(() => setSelectedRowKeys([]), [])
  const handleToggleHidden = useCallback(() => setShowHidden((v) => !v), [])
  const handleOpenCleanup = useCallback(() => setCleanupOpen(true), [])
  const handleClickMerge = useCallback(() => { void handleMerge() }, [handleMerge])
  const handleOpenUploadModal = useCallback(() => {
    void loadMergedFiles()
    setShowUploadModal(true)
  }, [loadMergedFiles])

  const folderToolbar = (
    <FolderToolbar
      inputFolders={inputFolders}
      outputFolder={outputFolder}
      scanning={scanning}
      hiddenFolderCount={hiddenFolders.length}
      showHidden={showHidden}
      onSelectInput={(index) => { void handleSelectInputFolderAt(index) }}
      onAddInput={handleAddInputFolder}
      onRemoveInput={(index) => { void handleRemoveInputFolder(index) }}
      onSelectOutput={handleSelectOutputFolder}
      onScan={handleScan}
      onOpenInput={(path) => { void handleOpenInputPath(path) }}
      onOpenOutput={handleOpenOutputDirectory}
      onToggleHidden={handleToggleHidden}
    />
  )

  return (
    <div className="vm-app">
      <div className="vm-ambient" aria-hidden="true">
        <span className="vm-blob vm-blob-1" />
        <span className="vm-blob vm-blob-2" />
        <span className="vm-blob vm-blob-3" />
        <span className="vm-blob vm-blob-4" />
      </div>

      <WorkspaceSidebar
        darkMode={darkMode}
        activeView={workspaceView}
        onSelectView={handleSelectWorkspaceView}
        onToggleDarkMode={onToggleDarkMode}
        ffmpegReady={ffmpegReady}
        onRefreshFfmpeg={() => { void refreshFfmpegStatus() }}
        mergedCount={mergedFiles.length}
        controlEnabled={controlEnabled}
        onOpenUpload={handleOpenUploadModal}
        onOpenCleanup={handleOpenCleanup}
        onOpenSettings={() => setShowSettings(true)}
      />

      <main className="vm-main" style={{ display: workspaceView === 'merge' ? undefined : 'none' }}>
        <header className="vm-topbar">
          <div>
            <p className="vm-topbar-eyebrow">Local Workspace · Aurora Glass</p>
            <h1 className="vm-topbar-title">视频自动合并</h1>
            <p className="vm-topbar-sub">录制分段按场次无损合并为 MP4，支持定时合并、手机控制与 B 站投稿</p>
          </div>
          <div className="vm-topbar-actions">
            <button type="button" className="vm-chip-btn" onClick={handleOpenUploadModal} title="查看待投稿文件">
              <UploadOutlined />
              <span>已合并</span>
              <span className="vm-count-badge">{mergedFiles.length}</span>
            </button>
            <button type="button" className="vm-icon-btn" onClick={() => setShowSettings(true)} title="设置" aria-label="设置">
              <SettingOutlined />
            </button>
            <button
              type="button"
              className="vm-icon-btn"
              onClick={() => onToggleDarkMode(!darkMode)}
              title={darkMode ? '切换到浅色模式' : '切换到深色模式'}
              aria-label={darkMode ? '切换到浅色模式' : '切换到深色模式'}
            >
              {darkMode ? <BulbFilled style={{ color: '#FFD60A' }} /> : <BulbOutlined />}
            </button>
          </div>
        </header>

        <HealthBanner />

        <HeroConsole
          folders={folders}
          selectedRowKeys={selectedRowKeys}
          batchProgress={batchProgress}
          processing={processing}
          progress={progress}
          statusText={statusText}
          elapsedSeconds={elapsedSeconds}
          onMerge={handleClickMerge}
          onCancelMerge={handleCancelMerge}
        />

        {cdpRunning && (
          <div className="vm-live-banner">
            <span className="vm-live-banner-icon"><SyncOutlined spin /></span>
            <div className="vm-live-banner-body">
              <div className="vm-live-banner-title">CDP 投稿进行中 · 已用时 {formatTime(cdpElapsed)}</div>
              <div className="vm-live-banner-sub">{cdpStatusText || '正在处理投稿任务'} · 可最小化或黑屏运行，请勿关闭投稿标签页</div>
            </div>
          </div>
        )}

        {lastMergeSummary && !processing && (
          <section className={`vm-result-card ${lastMergeSummary.failures.length > 0 ? 'has-failures' : 'is-success'}`}>
            <div className="vm-result-head">
              <span className="vm-result-icon">
                {lastMergeSummary.failures.length > 0 ? <ExclamationCircleFilled /> : <CheckCircleFilled />}
              </span>
              <div className="vm-result-title-wrap">
                <div className="vm-result-title">
                  上轮合并结果：成功 {lastMergeSummary.successCount} / {lastMergeSummary.totalCount} 组
                  {lastMergeSummary.failCount ? ` · 失败 ${lastMergeSummary.failCount}` : ''}
                  {lastMergeSummary.partialCount ? ` · ${lastMergeSummary.partialCount} 组有分段跳过` : ''}
                </div>
                <div className="vm-result-sub">合并产物保存在输出目录，可随时在「已合并」中投稿。</div>
              </div>
              <div className="vm-result-actions">
                {lastMergeSummary.failures.length > 0 && (
                  <>
                    <button type="button" className="vm-ghost-btn" onClick={handleCopyFailureReasons}>
                      <CopyOutlined /> 复制失败原因
                    </button>
                    <button type="button" className="vm-primary-pill" onClick={handleRetryFailed}>
                      <RedoOutlined /> 重试失败项
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="vm-ghost-btn"
                  onClick={() => {
                    setLastMergeSummary(null)
                    try { sessionStorage.removeItem(SUMMARY_STORAGE_KEY) } catch { /* ignore */ }
                  }}
                >
                  <CloseOutlined /> 关闭
                </button>
              </div>
            </div>
            {lastMergeSummary.failures.length > 0 ? (
              <div className="vm-result-body">
                {lastMergeSummary.failures.map((f) => (
                  <div className="vm-result-failure-row" key={f.key}>
                    <span className="vm-result-failure-name">{f.folderName}</span>
                    <span className="vm-result-failure-error">{f.error}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="vm-result-body">
                <span style={{ color: 'var(--vm-text-2)' }}>本轮全部任务均已进入合并收尾流程。</span>
              </div>
            )}
          </section>
        )}

        <div className="vm-workspace-grid">
          <div className="vm-col-main">
            {folders.length > 0 ? (
              <MergeTable
                folders={folders}
                headerActions={folderToolbar}
                selectedRowKeys={selectedRowKeys}
                selectedFolderKey={selectedFolder?.key || null}
                onSelectAll={handleSelectAllKeys}
                onClearSelection={handleClearSelection}
                onHideSelected={handleHideSelected}
                hiddenFolderCount={hiddenFolders.length}
                showHidden={showHidden}
                onToggleHidden={handleToggleHidden}
                onRowClick={handleRowClick}
                onSelectionChange={setSelectedRowKeys}
                genMergeFileName={genMergeFileName}
              />
            ) : (
              !scanning && !processing && (
                <section className="vm-glass-card vm-empty-card">
                  <div className="vm-empty-scope">{folderToolbar}</div>
                  <div className="vm-empty-icon"><ScanOutlined /></div>
                  <h2 className="vm-empty-title">
                    {inputFolder
                      ? (hiddenFolders.length > 0 ? '当前分组均已排除' : '没有发现待合并的视频')
                      : '还没有选择录制目录'}
                  </h2>
                  <p className="vm-empty-text">
                    {inputFolder
                      ? (hiddenFolders.length > 0
                          ? `有 ${hiddenFolders.length} 个已排除分组，可在右侧面板恢复；也可以调整同场间隔后重新扫描。`
                          : '请检查目录或调整同场判定间隔后重新扫描；已经合并过的场次不会重复出现。')
                      : '选择录播姬等工具产出的视频目录（支持添加多个目录，B站/抖音同时扫描），点击「扫描视频」或下方按钮开始。'}
                  </p>
                  <div className="vm-empty-action">
                    {!inputFolder ? (
                      <button type="button" className="vm-primary-pill" onClick={() => { void handleSelectInputFolderAt(0) }}>
                        <UploadOutlined /> 选择录制目录
                      </button>
                    ) : (
                      <button type="button" className="vm-primary-pill" onClick={() => { void handleScan() }} disabled={scanning}>
                        {scanning ? <SyncOutlined spin /> : <ScanOutlined />} {scanning ? '扫描中…' : '重新扫描'}
                      </button>
                    )}
                  </div>
                </section>
              )
            )}
          </div>

          <div className="vm-col-side">
            <SubFileList selectedFolder={selectedFolder} />
            {showHidden && hiddenFolders.length > 0 && (
              <HiddenFoldersPanel
                hiddenFolders={hiddenFolders}
                onRestoreOne={handleRestoreOne}
                onRestoreAll={handleRestoreAll}
              />
            )}
          </div>
        </div>

        <MergeActionBar
          processing={processing}
          progress={progress}
          statusText={statusText}
          elapsedSeconds={elapsedSeconds}
          batchProgress={batchProgress}
          folders={folders}
          selectedRowKeys={selectedRowKeys}
          onMerge={handleClickMerge}
          onCancelMerge={handleCancelMerge}
          onOpenDirectory={handleOpenInputDirectory}
          onOpenOutputDirectory={handleOpenOutputDirectory}
          onOpenCleanup={handleOpenCleanup}
        />
      </main>

      {recordingVisited && (
        <div
          className="vm-recording-stage"
          style={{ display: workspaceView === 'recording' ? undefined : 'none' }}
        >
          <RecordingConsoleView />
        </div>
      )}

      <SettingsDrawer
        visible={showSettings}
        onClose={() => setShowSettings(false)}
        config={{
          maxIntervalHours,
          concurrency,
          autoOpenFolder,
          autoOpenWebsite,
          pluginLinkage,
          autoCloseBrowser,
          autoCloseApp,
          runInBackground,
          controlEnabled,
          controlPort,
          controlPassword,
          inputFolder2,
          autoCleanEnabled,
          autoCleanDays,
          autoMergeEnabled,
          autoMergeTime,
          autoMergeUpload,
          uploadEngine,
          uploadVisibility
        }}
        onSave={async (newConfig) => {
          if (newConfig.maxIntervalHours !== undefined) setMaxIntervalHours(newConfig.maxIntervalHours)
          if (newConfig.concurrency !== undefined) setConcurrency(newConfig.concurrency)
          if (newConfig.autoOpenFolder !== undefined) setAutoOpenFolder(newConfig.autoOpenFolder)
          if (newConfig.autoOpenWebsite !== undefined) setAutoOpenWebsite(newConfig.autoOpenWebsite)
          if (newConfig.pluginLinkage !== undefined) setPluginLinkage(newConfig.pluginLinkage)
          if (newConfig.autoCloseBrowser !== undefined) setAutoCloseBrowser(newConfig.autoCloseBrowser)
          if (newConfig.autoCloseApp !== undefined) setAutoCloseApp(newConfig.autoCloseApp)
          if (newConfig.runInBackground !== undefined) setRunInBackground(newConfig.runInBackground)
          if (newConfig.controlEnabled !== undefined) setControlEnabled(newConfig.controlEnabled)
          if (newConfig.controlPort !== undefined) setControlPort(newConfig.controlPort)
          if (newConfig.controlPassword !== undefined) setControlPassword(newConfig.controlPassword ? '***' : '')
          let nextInputFolders = inputFolders
          if (newConfig.inputFolder2 !== undefined) {
            nextInputFolders = normalizeInputFolders([inputFolders[0] || '', newConfig.inputFolder2 || ''])
            setInputFolders(nextInputFolders)
          }
          if (newConfig.autoCleanEnabled !== undefined) setAutoCleanEnabled(newConfig.autoCleanEnabled)
          if (newConfig.autoCleanDays !== undefined) setAutoCleanDays(newConfig.autoCleanDays)
          if (newConfig.autoMergeEnabled !== undefined) setAutoMergeEnabled(newConfig.autoMergeEnabled)
          if (newConfig.autoMergeTime !== undefined) setAutoMergeTime(newConfig.autoMergeTime)
          if (newConfig.autoMergeUpload !== undefined) setAutoMergeUpload(newConfig.autoMergeUpload)
          if (newConfig.uploadEngine !== undefined) setUploadEngine(newConfig.uploadEngine === 'cdp' ? 'cdp' : 'extension')
          if (newConfig.uploadVisibility !== undefined) setUploadVisibility(newConfig.uploadVisibility)
          if (window.api) {
            await window.api.saveConfig({
              ...newConfig,
              ...(newConfig.inputFolder2 !== undefined
                ? {
                    inputFolders: nextInputFolders,
                    inputFolder: nextInputFolders[0] || '',
                    inputFolder2: nextInputFolders[1] || ''
                  }
                : {})
            })
          }
        }}
        darkMode={darkMode}
      />

      <FileCleanupModal
        open={cleanupOpen}
        onClose={() => setCleanupOpen(false)}
        onDeleted={() => {
          void handleScanRef.current(false)
          void loadMergedFiles()
        }}
      />

      <UploadModal
        visible={showUploadModal}
        mergedFiles={mergedFiles}
        uploading={uploading}
        uploadElapsed={uploadElapsed}
        uploadDone={uploadDone}
        uploadingFileNames={uploadingFileNames}
        selectedKeys={uploadSelectedKeys}
        onClose={() => {
          setShowUploadModal(false)
          setUploading(false)
          setUploadDone(false)
          if (uploadPollRef.current) clearInterval(uploadPollRef.current)
          uploadPollRef.current = null
        }}
        onSelectChange={setUploadSelectedKeys}
        onUpload={handleUpload}
        onDeleteFile={handleDeleteUploadFile}
      />
    </div>
  )
}

export default Home
