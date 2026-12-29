import { useState, useEffect, useCallback, useRef } from 'react'
import { Layout, Button, Space, Tag, message, Typography, Empty, Progress, Card } from 'antd'
import { MergeCellsOutlined, BulbOutlined, BulbFilled, SettingOutlined, UploadOutlined } from '@ant-design/icons'
import SettingsDrawer from './SettingsDrawer'
import FolderToolbar from '../components/FolderToolbar'
import MergeTable from '../components/MergeTable'
import SubFileList from '../components/SubFileList'
import HiddenFoldersPanel from '../components/HiddenFoldersPanel'
import MergeActionBar from '../components/MergeActionBar'
import UploadModal from '../components/UploadModal'
import FileCleanupModal from '../components/FileCleanupModal'
import { formatPercent, formatTime } from '../utils/format'

const { Header, Content } = Layout
const { Title, Text } = Typography

interface HomeProps {
  darkMode: boolean
  onToggleDarkMode: (value: boolean) => void
}

/** 判断分组是否在排除列表（兼容旧 key 格式「日期_标题」） */
function isHiddenGroup(f: { key: string; date: string; title: string }, hiddenKeys: Set<string>): boolean {
  return hiddenKeys.has(f.key) || hiddenKeys.has(`${f.date}_${f.title}`)
}

function Home({ darkMode, onToggleDarkMode }: HomeProps): JSX.Element {
  const [inputFolder, setInputFolder] = useState('')
  const [inputFolder2, setInputFolder2] = useState('')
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
  const [controlUrl, setControlUrl] = useState('')
  const [showSettings, setShowSettings] = useState(false)
  // 投稿弹窗状态
  const [mergedFiles, setMergedFiles] = useState<Array<{ index: number; name: string; path: string; mtime: number }>>([])
  const [showUploadModal, setShowUploadModal] = useState(false)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [uploadSelectedKeys, setUploadSelectedKeys] = useState<React.Key[]>([])
  const [uploading, setUploading] = useState(false)
  const [uploadElapsed, setUploadElapsed] = useState(0)
  const [uploadDone, setUploadDone] = useState(false)
  const [uploadingFileNames, setUploadingFileNames] = useState<string[]>([])
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const pluginPollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const uploadPollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const websiteOpenedRef = useRef(false)
  const folderOpenedRef = useRef(false)

  useEffect(() => {
    if (!window.api) return
    ;(async () => {
      // 第一步：加载配置
      let loadedInputFolder = ''
      let loadedOutputFolder = ''
      let loadedInputFolder2 = ''
      let loadedHiddenKeys: string[] = []
      try {
        const config = await window.api.loadConfig()
        if (config.inputFolder) {
          loadedInputFolder = config.inputFolder
          setInputFolder(config.inputFolder)
        }
        if (config.inputFolder2) {
          loadedInputFolder2 = config.inputFolder2
          setInputFolder2(config.inputFolder2)
        }
        if (config.outputFolder) {
          loadedOutputFolder = config.outputFolder
          setOutputFolder(config.outputFolder)
        }
        if (config.maxIntervalHours !== undefined) {
          setMaxIntervalHours(config.maxIntervalHours)
        }
        if (config.concurrency !== undefined) {
          setConcurrency(config.concurrency)
        }
        if (config.autoOpenWebsite !== undefined) {
          setAutoOpenWebsite(config.autoOpenWebsite)
        }
        if (config.autoOpenFolder !== undefined) {
          setAutoOpenFolder(config.autoOpenFolder)
        }
        if (config.pluginLinkage !== undefined) {
          setPluginLinkage(config.pluginLinkage)
        }
        if (config.uploadEngine !== undefined) {
          setUploadEngine(config.uploadEngine === 'cdp' ? 'cdp' : 'extension')
        }
        if (config.uploadVisibility !== undefined) {
          setUploadVisibility(config.uploadVisibility)
        }
        if (config.autoCloseBrowser !== undefined) {
          setAutoCloseBrowser(config.autoCloseBrowser)
        }
        if (config.autoCloseApp !== undefined) {
          setAutoCloseApp(config.autoCloseApp)
        }
        if (config.runInBackground !== undefined) {
          setRunInBackground(config.runInBackground)
        }
        if (config.controlEnabled !== undefined) {
          setControlEnabled(config.controlEnabled)
        }
        if (config.controlPort !== undefined) {
          setControlPort(config.controlPort)
        }
        if (config.controlPassword !== undefined) {
          setControlPassword(config.controlPassword)
        }
        if (config.autoCleanEnabled !== undefined) {
          setAutoCleanEnabled(config.autoCleanEnabled)
        }
        if (config.autoCleanDays !== undefined) {
          setAutoCleanDays(config.autoCleanDays)
        }
        if (config.autoMergeEnabled !== undefined) {
          setAutoMergeEnabled(config.autoMergeEnabled)
        }
        if (config.autoMergeTime) {
          setAutoMergeTime(config.autoMergeTime)
        }
        if (config.autoMergeUpload !== undefined) {
          setAutoMergeUpload(config.autoMergeUpload)
        }
        if (config.hiddenFolderKeys && Array.isArray(config.hiddenFolderKeys)) {
          loadedHiddenKeys = config.hiddenFolderKeys
          setHiddenFolderKeys(config.hiddenFolderKeys)
        }
      } catch (err) {
        console.warn('加载配置失败:', err)
      }

      // 获取手机控制地址
      try {
        const url = await window.api.getControlUrl()
        setControlUrl(url)
      } catch {
        // ignore
      }

      // 加载已合并文件列表（投稿页使用）
      try {
        const list = await window.api.getMergedFiles()
        setMergedFiles(list)
      } catch {
        // ignore
      }

      // 第二步：配置加载完成后，立即自动扫描（使用刚加载的排除列表）
      if (loadedInputFolder) {
        try {
          setScanning(true)
          const result: ScanResult = await window.api.scanFlvFiles(loadedInputFolder, 2.5, loadedOutputFolder || loadedInputFolder, undefined, loadedInputFolder2 || undefined)
          const hiddenSet = new Set(loadedHiddenKeys)
          const filtered = result.folders.filter((f) => !isHiddenGroup(f, hiddenSet))
          const hidden = result.folders.filter((f) => isHiddenGroup(f, hiddenSet))
          setFolders(filtered)
          setHiddenFolders(hidden)
          setSelectedRowKeys([])
          setSelectedFolder(null)
          const totalFiles = filtered.reduce((s, g) => s + g.fileCount, 0)
          if (totalFiles > 0) {
            message.success(`自动扫描完成，找到 ${filtered.length} 组待合并，共 ${totalFiles} 个片段`)
          }
        } catch {
          // ignore
        } finally {
          setScanning(false)
        }
      }
    })()
  }, [])

  // 监听配置变更（手机端操作后同步）
  useEffect(() => {
    if (!window.api) return
    const unsubscribe = window.api.onConfigUpdated(async () => {
      console.log('[Home] 收到配置变更通知，重新加载配置')
      try {
        const config = await window.api!.loadConfig()
        if (config.hiddenFolderKeys && Array.isArray(config.hiddenFolderKeys)) {
          setHiddenFolderKeys(config.hiddenFolderKeys)
        }
      } catch (err) {
        console.warn('重新加载配置失败:', err)
      }
    })
    return unsubscribe
  }, [])

  // CDP 投稿日志不再在界面上展示（用户要求去掉日志面板），主进程仍会落盘到 bili-cdp.log

  const genMergeFileName = useCallback((folder: FolderGroup) => {
    // 输出文件名带上该场开始时间，避免同一天多场直播合并时同名覆盖
    const pad = (n: number) => String(n).padStart(2, '0')
    const d = new Date(folder.startTimestamp || 0)
    const hhmmss = Number.isNaN(d.getTime())
      ? ''
      : `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    return `${folder.title}_${folder.date}${hhmmss ? '_' + hhmmss : ''}`
  }, [])

  const handleSelectInputFolder = useCallback(async () => {
    if (!window.api) return
    try {
      const folder = await window.api.selectFolder()
      setInputFolder(folder)
      const configToSave: Record<string, unknown> = { inputFolder: folder }
      if (!outputFolder) {
        setOutputFolder(folder)
        configToSave.outputFolder = folder
      }
      window.api.saveConfig(configToSave)
      setFolders([]); setHiddenFolderKeys([]); setHiddenFolders([])
      setShowHidden(false); setSelectedRowKeys([]); setSelectedFolder(null)
    } catch (err: any) { message.error(err.message || '选择文件夹失败') }
  }, [outputFolder])

  const handleSelectInputFolder2 = useCallback(async () => {
    if (!window.api) return
    try {
      const folder = await window.api.selectFolder()
      setInputFolder2(folder)
      window.api.saveConfig({ inputFolder2: folder })
      setFolders([]); setHiddenFolderKeys([]); setHiddenFolders([])
      setShowHidden(false); setSelectedRowKeys([]); setSelectedFolder(null)
    } catch (err: any) { message.error(err.message || '选择文件夹失败') }
  }, [])

  const handleSelectOutputFolder = useCallback(async () => {
    if (!window.api) return
    try {
      const folder = await window.api.selectOutputFolder()
      setOutputFolder(folder)
      window.api.saveConfig({ outputFolder: folder })
    } catch (err: any) {
      message.error(err.message || '选择输出文件夹失败')
    }
  }, [])

  // bypassCache=false 供事件驱动刷新使用（走主进程 10 秒扫描缓存，防事件风暴重复全量遍历）；
  // 手动点「扫描」保持默认 true。注意 onScan 可能被 Button onClick 直接引用而传入事件对象，
  // 因此只认显式 false，其他一律按 true 处理。
  const handleScan = useCallback(async (bypassCache?: unknown) => {
    if (!window.api) return
    if (!inputFolder) {
      message.warning('请先选择输入文件夹')
      return
    }
    setScanning(true)
    try {
      const result: ScanResult = await window.api.scanFlvFiles(inputFolder, maxIntervalHours, outputFolder || undefined, undefined, inputFolder2 || undefined, bypassCache !== false)
      const hiddenSet = new Set(hiddenFolderKeys)
      const filtered = result.folders.filter((f) => !isHiddenGroup(f, hiddenSet))
      // 保存被排除的完整对象用于显示
      const hidden = result.folders.filter((f) => isHiddenGroup(f, hiddenSet))
      setFolders(filtered)
      setHiddenFolders(hidden)
      setSelectedRowKeys([])
      setSelectedFolder(null)
      const totalFiles = filtered.reduce((s, g) => s + g.fileCount, 0)
      message.success(`扫描完成，找到 ${filtered.length} 组待合并，共 ${totalFiles} 个片段`)
    } catch (err: any) {
      message.error(err.message || '扫描失败')
    } finally {
      setScanning(false)
    }
  }, [inputFolder, hiddenFolderKeys, maxIntervalHours, outputFolder])

  // 加载已合并文件列表（投稿用）
  const loadMergedFiles = useCallback(async () => {
    if (!window.api) return
    try {
      const list = await window.api.getMergedFiles()
      setMergedFiles(list)
    } catch {
      // ignore
    }
  }, [])

  // 监听文件变更（手机端「清理」删除文件后同步刷新桌面端列表）
  useEffect(() => {
    if (!window.api) return
    const unsubscribe = window.api.onFilesChanged(() => {
      console.log('[Home] 收到文件变更通知，刷新分组和投稿列表')
      // 主进程在删除/合并/清理时已 clear 扫描缓存，这里走缓存即可（防事件风暴）
      handleScan(false)
      loadMergedFiles()
    })
    return unsubscribe
  }, [handleScan, loadMergedFiles])

  const handleMerge = useCallback(async () => {
    if (!window.api) return
    if (selectedRowKeys.length === 0) {
      message.warning('请至少选择1个文件夹进行合并')
      return
    }
    if (!outputFolder) {
      message.warning('请先选择输出文件夹')
      return
    }

    setProcessing(true)
    setProgress(0)
    setElapsedSeconds(0)
    setBatchProgress({})

    // 准备批量合并任务
    const tasks = selectedRowKeys.map((key) => {
      const folder = folders.find((f) => f.key === key)
      if (!folder) throw new Error(`找不到分组: ${key}`)

      const outputFileName = genMergeFileName(folder)
      const outputPath = outputFolder.replace(/[\\/]$/, '') + '/' + outputFileName + '.mp4'
      const filePaths = folder.files.map((f) => f.path)

      return {
        taskId: folder.key,
        filePaths,
        outputPath,
        folderName: folder.folderName
      }
    })

    // 启动统一轮询（1秒间隔）：同时更新进度和已用时间
    timerRef.current = setInterval(async () => {
      setElapsedSeconds((prev) => prev + 1)
      try {
        const progress = await window.api!.getBatchProgress()
        setBatchProgress(progress)
        // 计算总体进度
        const values = Object.values(progress)
        if (values.length > 0) {
          const totalProgress = values.reduce((sum, p) => sum + Math.max(0, p), 0) / values.length
          setProgress(totalProgress)
        }
      } catch (err) {
        console.warn('批量进度轮询失败:', err)
      }
    }, 1000)

    try {
      setStatusText(`正在并行合并 ${tasks.length} 个分组（并发数: ${concurrency}）`)

      // 调用批量合并API
      const results = await window.api.batchMergeVideos(tasks, concurrency)

      // 统计结果
      let successCount = 0
      let failCount = 0
      const successKeys: string[] = []

      for (const result of results) {
        if (result.success) {
          successCount++
          successKeys.push(result.taskId)
          if (result.warning) {
            message.warning(result.warning)
          }
        } else {
          failCount++
          message.error(`合并 ${result.folderName} 失败: ${result.error}`)
        }
      }

      // 移除成功的分组
      setFolders((prev) => prev.filter((f) => !successKeys.includes(f.key)))
      setSelectedRowKeys((prev) => prev.filter((k) => !successKeys.includes(k as string)))

      setProgress(100)
      setStatusText('')

      // 刷新已合并文件列表（更新投稿角标）
      loadMergedFiles()

      // 合并完成后自动打开输出文件夹和B站投稿页面（仅首次）
      if (successCount > 0 && window.api && outputFolder) {
        try {
          if (autoOpenFolder && !folderOpenedRef.current) {
            await window.api.openDirectory(outputFolder)
            folderOpenedRef.current = true
          }
          // 根据开关状态和是否已打开过来决定是否打开网站
          if (autoOpenWebsite && !websiteOpenedRef.current) {
            const successTasks = tasks.filter((t) => successKeys.includes(t.taskId))

            // CDP 引擎：不开浏览器，由主进程接管已登录浏览器完成投稿
            if (uploadEngine === 'cdp') {
              websiteOpenedRef.current = true
              const paths = successTasks.map((t) => t.outputPath)
              if (paths.length > 0) {
                message.info(`开始 CDP 投稿（${paths.length} 个视频），可最小化窗口或黑屏`)
                try {
                  const r = await window.api.biliUploadByCdp(paths)
                  message.success(`CDP 投稿完成：成功 ${r.succeeded}/${r.total}`)
                  // 显式退出进程（避免 runInBackground 下 window.close() 只隐藏到托盘）
                  if (autoCloseApp) await window.api.forceQuit()
                } catch (err: any) {
                  message.error(`CDP 投稿失败：${err?.message || '未知错误'}（详见控制台日志）`)
                }
              }
            } else {
            // 如果开启了插件联动，整批注册文件（共享同一个一次性批次完成令牌）并传递 URL
            let fileUrls: string[] = []
            if (pluginLinkage) {
              fileUrls = await window.api.registerFilesForServe(successTasks.map((t) => t.outputPath))
            }
            // 打开B站投稿页面，带文件 URL 参数（仅插件联动时）
            let bilibiliUrl = 'https://member.bilibili.com/platform/upload/video/frame'
            if (fileUrls.length > 0) {
              bilibiliUrl += '?autoFiles=' + fileUrls.map(u => encodeURIComponent(u)).join(',')
            }

            // 插件联动且开启最小化设置时，先记住当前前台窗口
            let prevHwnd = 0
            if (pluginLinkage && fileUrls.length > 0 && autoCloseBrowser) {
              prevHwnd = await window.api.getForegroundWindow()
            }

            await window.api.openExternal(bilibiliUrl)
            websiteOpenedRef.current = true

            // 插件联动且开启最小化设置时，仅当浏览器抢了焦点才最小化它
            if (pluginLinkage && fileUrls.length > 0 && autoCloseBrowser) {
              window.api.minimizeBrowser(prevHwnd)
            }

            // 插件联动开启时，轮询等待插件完成投稿，然后根据设置关闭
            if (pluginLinkage && fileUrls.length > 0) {
              let pollCount = 0
              const maxPoll = 600 // 最多等10分钟
              // 清理之前的插件轮询定时器（如果有）
              if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
              pluginPollTimerRef.current = setInterval(async () => {
                pollCount++
                try {
                  const done = await window.api.checkUploadDone()
                  if (done) {
                    if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
                    pluginPollTimerRef.current = null
                    console.log('[App] 插件投稿完成')
                    // 根据设置决定是否退出 App（走 forceQuit 真正退出，而非 runInBackground 下仅隐藏）
                    if (autoCloseApp) {
                      console.log('[App] 自动退出 App')
                      await window.api.forceQuit()
                    } else {
                      console.log('[App] 不自动关闭 App')
                    }
                  }
                } catch {
                  // ignore
                }
                if (pollCount >= maxPoll) {
                  if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
                  pluginPollTimerRef.current = null
                  message.info('等待插件完成信号超时（10 分钟），已停止自动关闭检测，请手动确认投稿状态')
                }
              }, 1000)
            }
            } // end of extension engine branch
          }
        } catch (err: any) {
          message.error(`自动打开投稿/上传失败：${err?.message || '未知错误'}`)
        }
      }

      if (failCount > 0) {
        message.warning(`合并完成：成功 ${successCount} 组，失败 ${failCount} 组`)
      } else {
        message.success(`合并完成！共处理 ${successCount} 组`)
      }
    } catch (err: any) {
      message.error(`批量合并失败: ${err.message}`)
    } finally {
      // 只停合并进度计时器；pluginPollTimerRef 是异步投稿完成轮询，必须保留到投稿完成/超时自行结束
      if (timerRef.current) clearInterval(timerRef.current)
      setProcessing(false)
    }
  }, [selectedRowKeys, folders, outputFolder, genMergeFileName, concurrency, loadMergedFiles, uploadEngine, autoCloseApp, autoOpenWebsite, autoOpenFolder, pluginLinkage, autoCloseBrowser])

  const handleOpenDirectory = useCallback(async () => {
    if (!window.api) return
    if (!inputFolder) {
      message.warning('请先选择文件夹')
      return
    }
    try {
      await window.api.openDirectory(inputFolder)
    } catch (err: any) {
      message.error(err.message || '打开目录失败')
    }
  }, [inputFolder])

  // 排除选中的分组（移到隐藏列表）
  const handleHideSelected = useCallback(() => {
    if (selectedRowKeys.length === 0) {
      message.warning('请先选择要排除的分组')
      return
    }
    const toHide = folders.filter((f) => selectedRowKeys.includes(f.key))
    const newKeys = [...hiddenFolderKeys, ...toHide.map((f) => f.key)]
    setHiddenFolderKeys(newKeys)
    setHiddenFolders((prev) => [...prev, ...toHide])
    setFolders((prev) => prev.filter((f) => !selectedRowKeys.includes(f.key)))
    setSelectedRowKeys([])
    setSelectedFolder(null)
    if (window.api) window.api.saveConfig({ hiddenFolderKeys: newKeys })
    message.success(`已排除 ${toHide.length} 个分组`)
  }, [selectedRowKeys, folders])

  // 恢复单个隐藏分组
  const handleRestoreOne = useCallback((key: string) => {
    const folder = hiddenFolders.find((f) => f.key === key)
    if (!folder) return
    // 同时移除新 key 和旧 key（日期_标题），兼容升级前的排除记录
    const legacyKey = key.replace(/_\d{6}$/, '')
    const newKeys = hiddenFolderKeys.filter((k) => k !== key && k !== legacyKey)
    setHiddenFolderKeys(newKeys)
    setHiddenFolders((prev) => prev.filter((f) => f.key !== key))
    setFolders((prev) => [...prev, folder])
    if (window.api) window.api.saveConfig({ hiddenFolderKeys: newKeys })
    message.success(`已恢复：${folder.folderName}`)
  }, [hiddenFolders, hiddenFolderKeys])

  // 恢复所有隐藏分组
  const handleRestoreAll = useCallback(() => {
    setFolders((prev) => [...prev, ...hiddenFolders])
    setHiddenFolderKeys([])
    setHiddenFolders([])
    setShowHidden(false)
    if (window.api) window.api.saveConfig({ hiddenFolderKeys: [] })
    message.success(`已恢复全部 ${hiddenFolders.length} 个分组`)
  }, [hiddenFolders])

  const handleRowClick = (record: FolderGroup) => {
    setSelectedFolder(record)
  }

  // 仅在页面组件卸载时清理所有定时器（不能在 handleMerge 结束时就清投稿完成轮询）
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
      if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
      if (uploadPollRef.current) clearInterval(uploadPollRef.current)
    }
  }, [])

  // 投稿上传处理
  const handleUpload = useCallback(async (selectedPaths: string[]) => {
    if (!window.api) return

    // CDP 引擎：不弹旧的「投稿进度」浮层。
    // 那个浮层是给旧扩展方案用的，文案写着「B站插件正在投稿 / 请勿关闭B站投稿页面」——
    // CDP 方案既不是插件投稿，也允许最小化/黑屏，弹出来只会误导。
    // 界面上不再展示日志面板（用户要求），结果靠顶部提示 + 落盘日志。
    if (uploadEngine === 'cdp') {
      setShowUploadModal(false)
      message.info(`开始 CDP 投稿（${selectedPaths.length} 个视频），可最小化窗口或黑屏`)
      try {
        await window.api.uploadMergedFiles(selectedPaths)
        message.success('CDP 投稿已结束')
      } catch (err: any) {
        message.error(`投稿失败：${err?.message || '未知错误'}`)
      }
      return
    }

    setUploading(true)
    setUploadElapsed(0)
    setUploadDone(false)
    try {
      // 提取文件名用于展示
      const names = selectedPaths.map(p => p.replace(/.*[/\\]/, ''))
      setUploadingFileNames(names)
      await window.api.uploadMergedFiles(selectedPaths)
      // 不关闭弹窗，开始轮询等待插件完成
      const startTime = Date.now()
      let pollCount = 0
      uploadPollRef.current = setInterval(async () => {
        pollCount++
        setUploadElapsed(Math.floor((Date.now() - startTime) / 1000))
        try {
          const done = await window.api!.checkUploadDone()
          if (done) {
            if (uploadPollRef.current) clearInterval(uploadPollRef.current)
            setUploadDone(true)
            // 刷新列表
            const list = await window.api!.getMergedFiles()
            setMergedFiles(list)
            setUploadSelectedKeys([])
          }
        } catch {
          // ignore
        }
        if (pollCount >= 600) {  // 10分钟超时
          if (uploadPollRef.current) clearInterval(uploadPollRef.current)
        }
      }, 1000)
    } catch (err: any) {
      message.error(err.message || '投稿失败')
      setUploading(false)
    }
  }, [uploadEngine])

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Header
        style={{
          background: 'var(--color-bg-header)',
          padding: '0 28px',
          display: 'flex',
          alignItems: 'center',
          height: 56,
          borderBottom: '1px solid var(--color-border-base)',
          boxShadow: 'var(--shadow-header)',
          transition: 'background-color 0.3s ease, border-color 0.3s ease',
          position: 'sticky',
          top: 0,
          zIndex: 10
        }}
      >
        <Title level={4} style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
          <MergeCellsOutlined style={{ fontSize: 22, color: 'var(--color-primary)' }} /> 视频自动合并工具
        </Title>
        <Tag color="green" style={{ marginLeft: 16 }}>FFmpeg 就绪</Tag>
        <div style={{ flex: 1 }} />
        <Space size={8}>
          <Button
            icon={<UploadOutlined />}
            onClick={() => {
              loadMergedFiles()
              setShowUploadModal(true)
            }}
            title="待投稿文件"
          >
            投稿
          </Button>
          <Button
            icon={<SettingOutlined />}
            onClick={() => setShowSettings(true)}
            title="设置"
          />
          <Button
            icon={darkMode ? <BulbFilled style={{ color: '#faad14' }} /> : <BulbOutlined />}
            onClick={() => onToggleDarkMode(!darkMode)}
            title={darkMode ? '切换到浅色模式' : '切换到深色模式'}
          >
            {darkMode ? '深色' : '浅色'}
          </Button>
        </Space>
      </Header>

      <Content style={{ padding: '24px 28px', overflow: 'auto' }}>
        <FolderToolbar
          inputFolder={inputFolder}
          outputFolder={outputFolder}
          scanning={scanning}
          onSelectInput={handleSelectInputFolder}
          onSelectOutput={handleSelectOutputFolder}
          onScan={handleScan}
        />

        {folders.length > 0 && (
          <>
            <MergeTable
              folders={folders}
              selectedRowKeys={selectedRowKeys}
              onSelectAll={() => setSelectedRowKeys(folders.map((f) => f.key))}
              onClearSelection={() => setSelectedRowKeys([])}
              onHideSelected={handleHideSelected}
              hiddenFolderCount={hiddenFolders.length}
              showHidden={showHidden}
              onToggleHidden={() => setShowHidden(!showHidden)}
              onRowClick={handleRowClick}
              onSelectionChange={setSelectedRowKeys}
              genMergeFileName={genMergeFileName}
            />

            <SubFileList selectedFolder={selectedFolder} />

            {/* 已排除分组面板 */}
            {showHidden && hiddenFolders.length > 0 && (
              <HiddenFoldersPanel
                hiddenFolders={hiddenFolders}
                onRestoreOne={handleRestoreOne}
                onRestoreAll={handleRestoreAll}
              />
            )}

            <MergeActionBar
              processing={processing}
              progress={progress}
              statusText={statusText}
              elapsedSeconds={elapsedSeconds}
              batchProgress={batchProgress}
              folders={folders}
              selectedRowKeys={selectedRowKeys}
              onMerge={handleMerge}
              onOpenDirectory={handleOpenDirectory}
              onOpenCleanup={() => setCleanupOpen(true)}
            />
          </>
        )}

        {folders.length === 0 && !scanning && !processing && (
          <Card size="small" style={{ marginTop: 16 }}>
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <span style={{ color: 'var(--color-text-secondary)' }}>
                  {inputFolder ? '未发现待合并的视频分组，请检查目录或调整设置' : '请选择视频文件所在目录，点击扫描开始'}
                </span>
              }
            />
          </Card>
        )}

        {processing && !folders.length && (
          <Card size="small">
            <Space direction="vertical" size="small" style={{ width: '100%' }}>
              <Text>{statusText || `正在合并... ${formatPercent(progress)}%  已用时 ${formatTime(elapsedSeconds)}`}</Text>
              <Progress percent={parseFloat(progress.toFixed(1))} status="active" format={() => `${formatPercent(progress)}%`} />
            </Space>
          </Card>
        )}
      </Content>

      {/* 设置面板 */}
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
        onSave={(newConfig) => {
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
          if (newConfig.inputFolder2 !== undefined) setInputFolder2(newConfig.inputFolder2)
          if (newConfig.autoCleanEnabled !== undefined) setAutoCleanEnabled(newConfig.autoCleanEnabled)
          if (newConfig.autoCleanDays !== undefined) setAutoCleanDays(newConfig.autoCleanDays)
          if (newConfig.autoMergeEnabled !== undefined) setAutoMergeEnabled(newConfig.autoMergeEnabled)
          if (newConfig.autoMergeTime !== undefined) setAutoMergeTime(newConfig.autoMergeTime)
          if (newConfig.autoMergeUpload !== undefined) setAutoMergeUpload(newConfig.autoMergeUpload)
          if (newConfig.uploadEngine !== undefined) setUploadEngine(newConfig.uploadEngine === 'cdp' ? 'cdp' : 'extension')
          if (newConfig.uploadVisibility !== undefined) setUploadVisibility(newConfig.uploadVisibility)
          if (window.api) {
            window.api.saveConfig(newConfig)
            // 刷新控制地址
            window.api.getControlUrl().then((url) => setControlUrl(url)).catch(() => {})
          }
        }}
        darkMode={darkMode}
      />

      {/* 清理文件面板（所有原文件 + 已合并文件，一键删除） */}
      <FileCleanupModal
        open={cleanupOpen}
        onClose={() => setCleanupOpen(false)}
        onDeleted={() => {
          // 删除后刷新分组列表和投稿列表（主进程已失效缓存，走缓存路径即可）
          handleScan(false)
          loadMergedFiles()
        }}
      />

      {/* 投稿弹窗 */}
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
        }}
        onSelectChange={setUploadSelectedKeys}
        onUpload={handleUpload}
      />

      {/* CDP 投稿日志面板已按用户要求移除（2026-12-05）：
          投稿过程不再在界面上刷日志，落盘日志仍在 %APPDATA%/video-merger/bili-cdp.log */}
    </Layout>
  )
}

export default Home
