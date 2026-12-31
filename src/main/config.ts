// config.ts - 配置管理：读写（脱敏日志 + 原子写入）、缓存、文件监听
// 从 index.ts 拆出；渲染进程 / 手机端 HTTP 的写入校验在各自入口用 sanitizeConfigPatch 完成。
// 安全规则：配置损坏时备份原文件并标记损坏，拒绝拿空对象覆盖全部旧配置；写盘失败返回 false。

import { app } from 'electron'
import { join, dirname, basename } from 'path'
import { statSync, existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, watch, copyFileSync } from 'fs'
import type { MergedSession } from './mergedFiles'
import { hashPassword, isPasswordHash, PASSWORD_MASK } from './authUtils'
import { migrateConfigData, CURRENT_CONFIG_VERSION } from '../shared/configMigrations'
import { maskRecorderSecrets, type RecorderConfig } from '../shared/recorderConfig'
import {
  applySecretsToRecorderConfig,
  loadRecorderSecrets,
  stripRecorderCookiesForDisk,
  syncRecorderCookiesToSecrets
} from './recorderSecrets'

export interface AppConfig {
  inputFolder?: string
  inputFolder2?: string
  /** 多输入目录（B站 / 抖音等同时扫描）；旧配置保留 inputFolder/inputFolder2 兼容 */
  inputFolders?: string[]
  outputFolder?: string
  darkMode?: boolean
  concurrency?: number
  maxIntervalHours?: number
  autoOpenWebsite?: boolean
  autoOpenFolder?: boolean
  autoCloseBrowser?: boolean
  autoCloseApp?: boolean
  runInBackground?: boolean
  controlEnabled?: boolean
  controlPort?: number
  controlPassword?: string
  pluginLinkage?: boolean
  hiddenFolderKeys?: string[]
  /** 已合并的直播场次清单（精确匹配用，方案 A） */
  mergedSessions?: MergedSession[]
  /** 自动清理：定时把 N 天前的录制片段与合并产物移至回收站（默认关闭，需显式开启） */
  autoCleanEnabled?: boolean
  /** 自动清理保留天数（默认 7 天） */
  autoCleanDays?: number
  /** 定时自动合并：到点自动扫描并合并所有待合并分组（默认关闭） */
  autoMergeEnabled?: boolean
  /** 定时自动合并时间，格式 HH:mm（24 小时制） */
  autoMergeTime?: string
  /** 定时合并完成后自动打开 B站投稿页 */
  autoMergeUpload?: boolean
  /** 录完即合：录制场次结束后自动合并为 MP4（默认开启，仅显式 false 关闭） */
  autoMergeAfterRecord?: boolean
  /** 投稿引擎：extension（兼容扩展方案）| cdp（主进程接管浏览器） */
  uploadEngine?: 'extension' | 'cdp'
  /** 投稿可见范围（CDP 方案用），默认「仅自己可见」（隐私优先） */
  uploadVisibility?: string
  /** CDP 方案：浏览器可执行文件（不填自动探测 Chrome → Edge） */
  biliBrowserPath?: string
  /** CDP 方案：浏览器用户数据目录（留空用独立 bili-profile） */
  biliProfileDir?: string
  /** CDP 方案：远程调试端口，默认 9333 */
  biliDebugPort?: number
  /** 内部记录：定时自动合并最近一次成功执行的本地日期（YYYY-MM-DD，防漏跑/重复跑） */
  autoMergeLastRunDate?: string
  /** 录播引擎全局配置（内置无头录制引擎读取本块并热加载；房间/状态/历史在 userData/recorder/） */
  recorder?: RecorderConfig
  /** 配置结构版本号（迁移用，见 src/shared/configMigrations.ts） */
  configVersion?: number
}

let configCache: AppConfig | null = null
let configLoadError: string | null = null
let configCorruptBackupDone = false
let lastConfigMtime = 0

export function isConfigLoadFailed(): boolean {
  return configLoadError !== null
}

export function getConfigPath(): string {
  const dir = join(app.getPath('userData'))
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return join(dir, 'config.json')
}

export function loadConfig(): AppConfig {
  if (configCache) return configCache
  const path = getConfigPath()
  if (!existsSync(path)) {
    configLoadError = null
    configCorruptBackupDone = false
    return {}
  }
  try {
    const data: unknown = JSON.parse(readFileSync(path, 'utf-8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('配置文件根节点不是普通对象')
    }
    const { config: migrated, changed } = migrateConfigData(data as Record<string, unknown>)
    const loaded = migrated as AppConfig
    // config.json 不保存明文 Cookie：加载时从 userData/recorder/secrets.json 合并回内存（权限/回显逻辑不变）
    if (loaded.recorder) {
      try {
        const secretsPath = join(dirname(path), 'recorder', 'secrets.json')
        applySecretsToRecorderConfig(loaded.recorder as unknown as Record<string, unknown>, loadRecorderSecrets(secretsPath))
      } catch (e) {
        console.error('[loadConfig] 读取录播密钥失败（继续使用配置文件中的 Cookie）：', e)
      }
    }
    configCache = loaded
    configLoadError = null
    configCorruptBackupDone = false
    // 迁移后原子落盘回写（saveConfig 内部同步 lastConfigMtime 防止 watcher 自触发循环）
    if (changed) saveConfig(configCache)
    return configCache
  } catch (e) {
    configLoadError = (e as Error)?.message || String(e)
    console.error('[loadConfig] 配置读取/解析失败，已拒绝后续覆盖写入:', configLoadError)
    // 只做一次备份，保留现场供人工恢复；不返回可被误合并写回的有效配置缓存
    if (!configCorruptBackupDone) {
      configCorruptBackupDone = true
      try {
        const bak = path + '.corrupt-' + Date.now() + '.bak'
        copyFileSync(path, bak)
        console.error('[loadConfig] 已备份损坏配置到:', bak)
      } catch (backupErr) {
        console.error('[loadConfig] 备份损坏配置失败:', backupErr)
      }
    }
    return {}
  }
}

export function saveConfig(config: AppConfig): boolean {
  try {
    // 配置处于损坏状态时拒绝用残缺 {} 覆盖磁盘，避免全量配置/场次记录丢失
    if (configLoadError) {
      console.error('[saveConfig] 当前配置已损坏且未恢复，拒绝覆盖写入（请恢复备份或删除损坏文件后重启）')
      return false
    }
    const current = configCache || loadConfig()
    if (configLoadError) return false
    // 密码脱敏占位符不回写；非空明文统一在落盘前转成 scrypt 哈希
    const patch: AppConfig = { ...config }
    if (patch.controlPassword === PASSWORD_MASK) {
      delete patch.controlPassword
    } else if (
      typeof patch.controlPassword === 'string' &&
      patch.controlPassword !== '' &&
      !isPasswordHash(patch.controlPassword)
    ) {
      patch.controlPassword = hashPassword(patch.controlPassword)
    }
    const merged: AppConfig = { ...current, ...patch }
    if (merged.configVersion === undefined) merged.configVersion = CURRENT_CONFIG_VERSION
    const path = getConfigPath()
    // 录播 Cookie 同步到独立 secrets.json：config.json 落盘时 Cookie 一律写空，内存中的 merged 保留真实值
    if (merged.recorder) {
      try {
        const secretsPath = join(dirname(path), 'recorder', 'secrets.json')
        syncRecorderCookiesToSecrets(merged.recorder as unknown as Record<string, unknown>, secretsPath)
      } catch (e) {
        console.error('[saveConfig] 同步录播 Cookie 到 secrets.json 失败：', e)
      }
    }
    const safeMerged: Record<string, unknown> = { ...merged }
    if (safeMerged.controlPassword) safeMerged.controlPassword = '***'
    if (safeMerged.recorder) safeMerged.recorder = maskRecorderSecrets(safeMerged.recorder as RecorderConfig)
    console.log('[saveConfig] 写入:', JSON.stringify(safeMerged))
    // 原子写入：先写临时文件再重命名（落盘副本剥离明文 Cookie）
    const diskConfig = stripRecorderCookiesForDisk(merged)
    const tmpPath = path + '.tmp'
    writeFileSync(tmpPath, JSON.stringify(diskConfig, null, 2), 'utf-8')
    renameSync(tmpPath, path)
    configCache = merged
    try { lastConfigMtime = statSync(path).mtimeMs } catch { /* ignore */ }
    return true
  } catch (e) {
    console.error('[saveConfig] 写入失败:', e)
    try { const tmp = getConfigPath() + '.tmp'; if (existsSync(tmp)) unlinkSync(tmp) } catch { /* ignore */ }
    return false
  }
}

export function invalidateConfigCache(): void {
  configCache = null
}

// ============ 配置文件监听（外部/手机端写入 config.json 后同步到电脑端） ============

let configWatcher: ReturnType<typeof watch> | null = null
let configDebounceTimer: NodeJS.Timeout | null = null

/**
 * 监听所在目录（原子替换 rename 会替换文件句柄，直接 watch 文件本身会丢后续事件）。
 * 同时处理 change / rename；自身 saveConfig 已同步 lastConfigMtime，防抖后 mtime 不变则不重复通知。
 */
export function startConfigWatcher(onChanged: () => void): void {
  if (configWatcher) return
  const configPath = getConfigPath()
  const configDir = dirname(configPath)
  const configBase = basename(configPath)

  // 启动时清理可能残留的 .tmp 文件（上次原子写入中断导致）
  const tmpPath = configPath + '.tmp'
  if (existsSync(tmpPath)) {
    try {
      unlinkSync(tmpPath)
      console.log('[startConfigWatcher] 清理残留临时文件:', tmpPath)
    } catch (e) {
      console.warn('[startConfigWatcher] 清理临时文件失败:', e)
    }
  }

  try {
    if (existsSync(configPath)) lastConfigMtime = statSync(configPath).mtimeMs

    configWatcher = watch(configDir, (eventType, filename) => {
      if (eventType !== 'change' && eventType !== 'rename') return
      if (filename && String(filename) !== configBase) return
      if (configDebounceTimer) clearTimeout(configDebounceTimer)
      configDebounceTimer = setTimeout(() => {
        configDebounceTimer = null
        try {
          if (!existsSync(configPath)) return
          const stat = statSync(configPath)
          if (stat.mtimeMs !== lastConfigMtime) {
            lastConfigMtime = stat.mtimeMs
            invalidateConfigCache()
            configLoadError = null
            onChanged()
            console.log('[configWatcher] 配置文件外部变更，已通知')
          }
        } catch {
          // 文件可能正在写入，下一轮事件再处理
        }
      }, 500)
    })
    console.log('[configWatcher] 已开始监听配置目录')
  } catch (e) {
    console.error('[configWatcher] 启动监听失败:', e)
  }
}

/** 停止配置文件监听（应用退出时调用） */
export function stopConfigWatcher(): void {
  if (configWatcher) {
    configWatcher.close()
    configWatcher = null
    console.log('[configWatcher] 已停止监听')
  }
  if (configDebounceTimer) {
    clearTimeout(configDebounceTimer)
    configDebounceTimer = null
  }
}
