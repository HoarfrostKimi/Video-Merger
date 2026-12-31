// hooks/useScanWorkspace.ts - 首页扫描工作区：目录选择、首扫/手动扫描、排除分组、文件变更刷新
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Key, MutableRefObject } from 'react'
import { message } from 'antd'
import { genSessionBaseName, computeHiddenKeysAfterRestore } from '../../../shared/naming'
import { normalizeInputFolders } from '../../../shared/inputFolders'
import { getErrorMessage } from '../../../shared/errorMessage'
import type { AppConfigController } from './useAppConfig'

export interface ScanWorkspaceDeps {
  config: AppConfigController
  /** 合并后会话标记：换了输入目录要重新允许「首次自动打开目录/投稿页」 */
  folderOpenedRef: MutableRefObject<boolean>
  websiteOpenedRef: MutableRefObject<boolean>
}

function isHiddenGroup(f: { key: string; date: string; title: string }, hiddenKeys: Set<string>): boolean {
  return hiddenKeys.has(f.key) || hiddenKeys.has(`${f.date}_${f.title}`)
}

export function useScanWorkspace({ config, folderOpenedRef, websiteOpenedRef }: ScanWorkspaceDeps) {
  const {
    inputFolders, outputFolder, setOutputFolder,
    hiddenFolderKeys, setHiddenFolderKeys, maxIntervalHours,
    saveInputFolders, saveConfigPatch, applyConfig,
  } = config

  const [folders, setFolders] = useState<FolderGroup[]>([])
  const [hiddenFolders, setHiddenFolders] = useState<FolderGroup[]>([])
  const [showHidden, setShowHidden] = useState(false)
  const [selectedRowKeys, setSelectedRowKeys] = useState<Key[]>([])
  const [selectedFolder, setSelectedFolder] = useState<FolderGroup | null>(null)
  const [scanning, setScanning] = useState(false)

  const handleScanRef = useRef<(bypassCache?: unknown) => Promise<void>>(async () => {})
  const inputFolder = inputFolders[0] || ''

  // 首次进入：加载配置 → 按配置中的目录自动首扫（沿用刚加载的同场间隔）
  useEffect(() => {
    if (!window.api) return
    ;(async () => {
      let loadedInputFolders: string[] = []
      let loadedOutputFolder = ''
      let loadedHiddenKeys: string[] = []
      let loadedMaxIntervalHours = 2.5
      try {
        const cfg = await window.api.loadConfig()
        const summary = applyConfig(cfg)
        loadedInputFolders = summary.inputFolders
        loadedOutputFolder = summary.outputFolder
        loadedHiddenKeys = summary.hiddenFolderKeys
        loadedMaxIntervalHours = summary.maxIntervalHours
      } catch (err) {
        console.warn('加载配置失败:', err)
      }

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
        } catch {
          /* ignore */
        } finally {
          setScanning(false)
        }
      }
    })()
    // 仅首次挂载执行：读取配置并用其中的目录完成首扫（applyConfig 为稳定 useCallback，故意不列入依赖）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 手机端/外部改配置后（config:updated 事件已修正频道名）完整同步配置与列表
  useEffect(() => {
    if (!window.api) return
    const unsubscribe = window.api.onConfigUpdated(async () => {
      try {
        const cfg = await window.api!.loadConfig()
        const summary = applyConfig(cfg)
        const hSet = new Set(summary.hiddenFolderKeys)
        if (summary.inputFolders.length > 0) {
          const result = await window.api!.scanFlvFiles(
            summary.inputFolders, summary.maxIntervalHours, summary.outputFolder || undefined, undefined, undefined, false
          )
          setFolders(result.folders.filter((f) => !isHiddenGroup(f, hSet)))
          setHiddenFolders(result.folders.filter((f) => isHiddenGroup(f, hSet)))
        }
      } catch (err) {
        console.warn('同步外部配置变更失败:', err)
      }
    })
    return unsubscribe
  }, [applyConfig])

  const genMergeFileName = useCallback((folder: FolderGroup) => genSessionBaseName(folder), [])

  const resetScanState = useCallback(() => {
    setFolders([])
    setHiddenFolders([])
    setShowHidden(false)
    setSelectedRowKeys([])
    setSelectedFolder(null)
  }, [])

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
    } catch (err) {
      message.error(getErrorMessage(err, '选择文件夹失败'))
    }
  }, [inputFolders, outputFolder, saveInputFolders, setOutputFolder, resetScanState, folderOpenedRef, websiteOpenedRef])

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
    } catch (err) {
      message.error(getErrorMessage(err, '打开目录失败'))
    }
  }, [])

  const handleSelectOutputFolder = useCallback(async () => {
    if (!window.api) return
    try {
      const folder = await window.api.selectOutputFolder()
      setOutputFolder(folder)
      await window.api.saveConfig({ outputFolder: folder })
      folderOpenedRef.current = false
    } catch (err) {
      message.error(getErrorMessage(err, '选择输出文件夹失败'))
    }
  }, [setOutputFolder, folderOpenedRef])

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
      const visibleGroups = result.folders.filter((f) => !isHiddenGroup(f, hiddenSet))
      setFolders(visibleGroups)
      setHiddenFolders(result.folders.filter((f) => isHiddenGroup(f, hiddenSet)))
      setSelectedRowKeys([])
      setSelectedFolder(null)
      const totalFiles = visibleGroups.reduce((s, g) => s + g.fileCount, 0)
      message.success(`扫描完成，找到 ${visibleGroups.length} 组待合并，共 ${totalFiles} 个片段`)
    } catch (err) {
      message.error(getErrorMessage(err, '扫描失败'))
    } finally {
      setScanning(false)
    }
  }, [inputFolders, hiddenFolderKeys, maxIntervalHours, outputFolder])
  handleScanRef.current = handleScan

  /** 用最近一次闭包里的 handleScan（供文件变更事件/清理弹窗回调，不重新订阅） */
  const refreshScan = useCallback((bypassCache?: unknown) => handleScanRef.current(bypassCache), [])

  const handleOpenInputDirectory = useCallback(async () => {
    if (!window.api || !inputFolder) {
      message.warning('请先选择输入目录')
      return
    }
    try {
      await window.api.openDirectory(inputFolder)
    } catch (err) {
      message.error(getErrorMessage(err, '打开目录失败'))
    }
  }, [inputFolder])

  const handleOpenOutputDirectory = useCallback(async () => {
    if (!window.api || !outputFolder) {
      message.warning('请先选择输出目录')
      return
    }
    try {
      await window.api.openDirectory(outputFolder)
    } catch (err) {
      message.error(getErrorMessage(err, '打开目录失败'))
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
    void saveConfigPatch({ hiddenFolderKeys: newKeys })
    message.success(`已排除 ${toHide.length} 个分组`)
  }, [selectedRowKeys, folders, hiddenFolderKeys, setHiddenFolderKeys, saveConfigPatch])

  const handleRestoreOne = useCallback((key: string) => {
    const folder = hiddenFolders.find((f) => f.key === key)
    if (!folder) return
    // 若存在旧宽 key 只解除目标场次，保留同日其他场次排除
    const newKeys = computeHiddenKeysAfterRestore(hiddenFolderKeys, key, hiddenFolders)
    setHiddenFolderKeys(newKeys)
    setHiddenFolders((prev) => prev.filter((f) => f.key !== key))
    setFolders((prev) => (prev.some((f) => f.key === folder.key) ? prev : [...prev, folder]))
    void saveConfigPatch({ hiddenFolderKeys: newKeys })
    message.success(`已恢复：${folder.folderName}`)
  }, [hiddenFolders, hiddenFolderKeys, setHiddenFolderKeys, saveConfigPatch])

  const handleRestoreAll = useCallback(() => {
    setFolders((prev) => [...prev, ...hiddenFolders.filter((h) => !prev.some((p) => p.key === h.key))])
    setHiddenFolderKeys([])
    setHiddenFolders([])
    setShowHidden(false)
    void saveConfigPatch({ hiddenFolderKeys: [] })
    message.success(`已恢复全部 ${hiddenFolders.length} 个分组`)
  }, [hiddenFolders, setHiddenFolderKeys, saveConfigPatch])

  const handleRowClick = useCallback((record: FolderGroup) => {
    setSelectedFolder(record)
  }, [])

  const handleSelectAllKeys = useCallback((keys: Key[]) => setSelectedRowKeys(keys), [])
  const handleClearSelection = useCallback(() => setSelectedRowKeys([]), [])
  const handleToggleHidden = useCallback(() => setShowHidden((v) => !v), [])

  return {
    folders, setFolders,
    hiddenFolders,
    showHidden,
    selectedRowKeys, setSelectedRowKeys,
    selectedFolder,
    scanning,
    inputFolder,
    genMergeFileName,
    handleScan,
    refreshScan,
    handleSelectInputFolderAt,
    handleAddInputFolder,
    handleRemoveInputFolder,
    handleOpenInputPath,
    handleSelectOutputFolder,
    handleOpenInputDirectory,
    handleOpenOutputDirectory,
    handleHideSelected,
    handleRestoreOne,
    handleRestoreAll,
    handleRowClick,
    handleSelectAllKeys,
    handleClearSelection,
    handleToggleHidden,
  }
}

export type ScanWorkspaceController = ReturnType<typeof useScanWorkspace>
