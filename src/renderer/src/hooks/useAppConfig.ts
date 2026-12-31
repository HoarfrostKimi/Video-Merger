// hooks/useAppConfig.ts - 首页配置状态集中管理：初始/外部配置映射写入 state，保存到 config.json
import { useCallback, useState } from 'react'
import { normalizeInputFolders } from '../../../shared/inputFolders'

export interface LoadedConfigSummary {
  inputFolders: string[]
  outputFolder: string
  hiddenFolderKeys: string[]
  maxIntervalHours: number
}

export function useAppConfig() {
  const [inputFolders, setInputFolders] = useState<string[]>([])
  const [outputFolder, setOutputFolder] = useState('')
  const [hiddenFolderKeys, setHiddenFolderKeys] = useState<string[]>([])
  const [maxIntervalHours, setMaxIntervalHours] = useState(2.5)
  const [concurrency, setConcurrency] = useState(3)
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
  const [autoMergeAfterRecord, setAutoMergeAfterRecord] = useState(true)
  const [autoMergeEnabled, setAutoMergeEnabled] = useState(false)
  const [autoMergeTime, setAutoMergeTime] = useState('03:00')
  const [autoMergeUpload, setAutoMergeUpload] = useState(false)

  /** 把 loadConfig 读到的配置写入本地 state，返回首扫/外部刷新要用的摘要（首次加载与 config:updated 共用） */
  const applyConfig = useCallback((cfg: AppConfig): LoadedConfigSummary => {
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
    if (cfg.autoMergeAfterRecord !== undefined) setAutoMergeAfterRecord(cfg.autoMergeAfterRecord)
    if (cfg.autoMergeEnabled !== undefined) setAutoMergeEnabled(cfg.autoMergeEnabled)
    if (cfg.autoMergeTime) setAutoMergeTime(cfg.autoMergeTime)
    if (cfg.autoMergeUpload !== undefined) setAutoMergeUpload(cfg.autoMergeUpload)
    const hKeys = Array.isArray(cfg.hiddenFolderKeys) ? cfg.hiddenFolderKeys : []
    setHiddenFolderKeys(hKeys)
    return {
      inputFolders: nextFolders,
      outputFolder: cfg.outputFolder || '',
      hiddenFolderKeys: hKeys,
      maxIntervalHours: cfg.maxIntervalHours ?? 2.5,
    }
  }, [])

  const saveConfigPatch = useCallback(async (patch: Record<string, unknown>): Promise<void> => {
    if (!window.api) return
    await window.api.saveConfig(patch)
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

  /** 设置抽屉保存：先更新本地 state，再原子写盘（inputFolder2 变化时同步 inputFolders 数组与旧字段） */
  const saveFromSettingsDrawer = useCallback(async (newConfig: Partial<AppConfig>): Promise<void> => {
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
    if (newConfig.autoMergeAfterRecord !== undefined) setAutoMergeAfterRecord(newConfig.autoMergeAfterRecord)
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
  }, [inputFolders])

  return {
    inputFolders, setInputFolders,
    outputFolder, setOutputFolder,
    hiddenFolderKeys, setHiddenFolderKeys,
    maxIntervalHours, setMaxIntervalHours,
    concurrency, setConcurrency,
    autoOpenWebsite, setAutoOpenWebsite,
    autoOpenFolder, setAutoOpenFolder,
    pluginLinkage, setPluginLinkage,
    uploadEngine, setUploadEngine,
    uploadVisibility, setUploadVisibility,
    autoCloseBrowser, setAutoCloseBrowser,
    autoCloseApp, setAutoCloseApp,
    runInBackground, setRunInBackground,
    controlEnabled, setControlEnabled,
    controlPort, setControlPort,
    controlPassword, setControlPassword,
    autoCleanEnabled, setAutoCleanEnabled,
    autoCleanDays, setAutoCleanDays,
    autoMergeAfterRecord, setAutoMergeAfterRecord,
    autoMergeEnabled, setAutoMergeEnabled,
    autoMergeTime, setAutoMergeTime,
    autoMergeUpload, setAutoMergeUpload,
    applyConfig,
    saveConfigPatch,
    saveInputFolders,
    saveFromSettingsDrawer,
  }
}

export type AppConfigController = ReturnType<typeof useAppConfig>
