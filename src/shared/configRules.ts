// configRules.ts - 主进程 / preload / 桌面端 / 手机端共享的配置数值范围（单一事实来源）

export const CONFIG_LIMITS = {
  concurrency: { min: 1, max: 4 },
  maxIntervalHours: { min: 0.5, max: 12 },
  autoCleanDays: { min: 1, max: 365 },
  controlPort: { min: 1024, max: 65535 },
  biliDebugPort: { min: 1024, max: 65535 }
} as const
