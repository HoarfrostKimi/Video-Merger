// config.ts - 配置管理：读写（脱敏日志 + 原子写入）、缓存、文件监听
// 从 index.ts 拆出；渲染进程 / 手机端 HTTP 的写入校验在各自入口用 sanitizeConfigPatch 完成。

import { app } from 'electron'
import { join } from 'path'
import { statSync, existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, watch } from 'fs'
import type { MergedSession } from './mergedFiles'
import { hashPassword, isPasswordHash, PASSWORD_MASK } from './authUtils'

export interface AppConfig {
  inputFolder?: string
  inputFolder2?: string
  outputFolder?: string
  outputFileName?: string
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
  /** 定时合并完成后自动打开 B站投稿页（配合插件自动上传） */
  autoMergeUpload?: boolean
  /**
   * 投稿引擎：
   *   'extension' = 旧方案（打开浏览器 + autoFiles 参数 + Chrome 扩展 content script）
   *   'cdp'       = 新方案（主进程经 CDP 接管已登录浏览器，抗节流、无静默跳过）
   * 默认 extension —— 旧流程完全保留，出问题切回去即可。
   */
  uploadEngine?: 'extension' | 'cdp'
  /** 投稿可见范围（CDP 方案用），默认「仅自己可见」（隐私优先） */
  uploadVisibility?: string
  /** CDP 方案：浏览器可执行文件（不填自动探测 Chrome → Edge） */
  biliBrowserPath?: string
  /**
   * CDP 方案：浏览器用户数据目录。
   * 留空 = 用独立目录（<userData>/bili-profile），不与日常浏览器冲突，首次需登录一次 B站。
   * 填 Chrome/Edge 的真实 User Data 路径可复用现有登录态，但要求该浏览器未在运行。
   */
  biliProfileDir?: string
  /** CDP 方案：远程调试端口，默认 9333 */
  biliDebugPort?: number
}

let configCache: AppConfig | null = null

export function getConfigPath(): string {
  const dir = join(app.getPath('userData'))
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return join(dir, 'config.json')
}

export function loadConfig(): AppConfig {
  if (configCache) return configCache
  try {
    const path = getConfigPath()
    if (existsSync(path)) {
      const data = JSON.parse(readFileSync(path, 'utf-8'))
      configCache = data
      return data
    }
  } catch (e) {
    console.error('[loadConfig] 失败:', e)
  }
  return {}
}

export function saveConfig(config: AppConfig): void {
  try {
    const current = configCache || loadConfig()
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
    const merged = { ...current, ...patch }
    const path = getConfigPath()
    // 只打印非敏感信息（不打印控制密码）
    const safeMerged: Record<string, unknown> = { ...merged }
    if (safeMerged.controlPassword) safeMerged.controlPassword = '***'
    console.log('[saveConfig] 写入:', JSON.stringify(safeMerged))
    // 原子写入：先写临时文件再重命名，防止写入中断导致配置损坏
    const tmpPath = path + '.tmp'
    writeFileSync(tmpPath, JSON.stringify(merged, null, 2), 'utf-8')
    renameSync(tmpPath, path)
    configCache = merged
  } catch (e) {
    console.error('[saveConfig] 写入失败:', e)
  }
}

export function invalidateConfigCache(): void {
  configCache = null
}

// ============ 配置文件监听（手机端修改配置时同步到电脑端） ============

let configWatcher: ReturnType<typeof watch> | null = null
let lastConfigMtime = 0
let configDebounceTimer: NodeJS.Timeout | null = null // 防抖计时器

/**
 * 启动配置文件监听。检测到外部变更（防抖 500ms）后失效缓存并调用 onChanged
 * （由 index 注入：刷新控制服务器配置、同步排除列表、通知渲染进程）。
 */
export function startConfigWatcher(onChanged: () => void): void {
  if (configWatcher) return
  const configPath = getConfigPath()
  if (!existsSync(configPath)) return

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
    const stat = statSync(configPath)
    lastConfigMtime = stat.mtimeMs

    configWatcher = watch(configPath, (eventType) => {
      if (eventType === 'change') {
        // 防抖：500ms 内的多次变更只触发一次
        if (configDebounceTimer) clearTimeout(configDebounceTimer)
        configDebounceTimer = setTimeout(() => {
          configDebounceTimer = null
          try {
            const stat = statSync(configPath)
            if (stat.mtimeMs !== lastConfigMtime) {
              lastConfigMtime = stat.mtimeMs
              invalidateConfigCache()
              onChanged()
              console.log('[configWatcher] 配置文件变更，已通知')
            }
          } catch {
            // 文件可能正在写入，忽略错误
          }
        }, 500)
      }
    })
    console.log('[configWatcher] 已开始监听配置文件')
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