// configMigrations.ts - config.json 配置版本迁移（纯函数，主进程 loadConfig 调用；不依赖 electron，可单测）
import { CONFIG_LIMITS } from './configRules'

/** 当前配置结构版本号：每次做“删除旧字段/改字段含义”类结构变更时递增并加一条迁移分支 */
export const CURRENT_CONFIG_VERSION = 2

const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v))

/**
 * 迁移配置数据到当前版本。
 * 规则：
 * - 不删改用户已显式开启的安全相关开关（例如显式写过 autoCleanEnabled: true 的配置保持原值，只规范类型与死字段）；
 * - 若配置来自更高版本（用户在多版本间切换），不强行降级 configVersion，原样返回并保留未知字段。
 */
export function migrateConfigData(raw: Record<string, unknown>): {
  config: Record<string, unknown>
  changed: boolean
  fromVersion: number
} {
  const rawVersion = Number(raw.configVersion)
  const fromVersion = Number.isInteger(rawVersion) && rawVersion >= 0 ? rawVersion : 0

  if (fromVersion > CURRENT_CONFIG_VERSION) {
    return { config: { ...raw }, changed: false, fromVersion }
  }

  const cfg: Record<string, unknown> = { ...raw }

  // v0（无版本号的历史配置）→ v1：
  // 1) 剔除已删除的死字段 outputFileName；2) 数值范围与枚举白名单收敛；3) 打上版本标记
  if (fromVersion < 1) {
    delete cfg.outputFileName

    if (cfg.concurrency !== undefined && typeof cfg.concurrency === 'number' && Number.isFinite(cfg.concurrency)) {
      cfg.concurrency = Math.round(clamp(cfg.concurrency, CONFIG_LIMITS.concurrency.min, CONFIG_LIMITS.concurrency.max))
    }
    if (cfg.maxIntervalHours !== undefined && typeof cfg.maxIntervalHours === 'number' && Number.isFinite(cfg.maxIntervalHours)) {
      cfg.maxIntervalHours = clamp(cfg.maxIntervalHours, CONFIG_LIMITS.maxIntervalHours.min, CONFIG_LIMITS.maxIntervalHours.max)
    }
    if (cfg.autoCleanDays !== undefined && typeof cfg.autoCleanDays === 'number' && Number.isFinite(cfg.autoCleanDays)) {
      cfg.autoCleanDays = Math.round(clamp(cfg.autoCleanDays, CONFIG_LIMITS.autoCleanDays.min, CONFIG_LIMITS.autoCleanDays.max))
    }
    if (cfg.controlPort !== undefined && typeof cfg.controlPort === 'number' && Number.isFinite(cfg.controlPort)) {
      cfg.controlPort = Math.round(clamp(cfg.controlPort, CONFIG_LIMITS.controlPort.min, CONFIG_LIMITS.controlPort.max))
    }

    if (cfg.uploadVisibility !== undefined && !['公开可见', '仅自己可见', '仅互关可见'].includes(String(cfg.uploadVisibility))) {
      cfg.uploadVisibility = '仅自己可见' // 隐私失败安全：非法可见范围回退私密
    }
    cfg.configVersion = 1
  }

  // v1 → v2：移除浏览器扩展投稿方案及其专属开关，投稿统一走原生 CDP
  if (fromVersion < 2) {
    delete cfg.uploadEngine
    delete cfg.pluginLinkage
    delete cfg.autoCloseBrowser
    cfg.configVersion = 2
  }

  return { config: cfg, changed: true, fromVersion }
}
