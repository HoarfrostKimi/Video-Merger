// recorderConfig.ts - 录播引擎配置模型：默认值、范围校验与脱敏（主进程与测试共用，纯函数不依赖 electron）
// 字段与 recorder-engine/src/config.js 保持一致；录制引擎只读 config.json 的 recorder 块并热加载。

export interface RecorderPlatformConfig {
  quality: string | number
  formatName?: string
  codecName?: string
  source?: string
  api?: string
  uid?: string
  /** 登录 Cookie（敏感，日志与接口回显必须脱敏） */
  cookie?: string
  cookieMode?: string
  doubleScreen?: boolean
  useM3U8Proxy?: boolean
  segmentOnTitleChange?: boolean
  checkInterval?: number | null
  maxThreadCount?: number | null
  waitTime?: number | null
}

export interface RecorderConfig {
  /** 录制根目录；空 = 沿用 App 第一个输入目录 */
  savePath: string
  /** 文件名模板（相对 savePath），沿用旧版占位符：{platform}/{owner}/{year}-{month}-{date} {hour}-{min}-{sec}-{ms} {title} */
  nameRule: string
  /** 自动录制总开关（开播自动检查并录制） */
  autoRecord: boolean
  quality: string
  /** 检查间隔（秒） */
  checkInterval: number
  maxThreadCount: number
  /** 每次检查后等待（毫秒） */
  waitTime: number
  /** 分段时长（分钟，0=不分段） */
  segment: number
  /** 画质重试次数（-1 表示始终严格画质） */
  qualityRetry: number
  videoFormat: 'auto' | 'flv' | 'ts' | 'm4s' | 'mp4' | 'mkv'
  /** 仅支持 ffmpeg（兼容旧字段，读取时统一落回 ffmpeg） */
  recorderType: 'ffmpeg'
  /** 异常中断后立即重试 */
  recordRetryImmediately: boolean
  debugLevel: 'none' | 'basic' | 'verbose'
  bilibili: RecorderPlatformConfig
  douyin: RecorderPlatformConfig
  huya: RecorderPlatformConfig
}

export const RECORDER_DEFAULTS: RecorderConfig = {
  savePath: '',
  nameRule: '{platform}/{owner}/{year}-{month}-{date} {hour}-{min}-{sec}-{ms} {title}',
  autoRecord: true,
  quality: 'highest',
  checkInterval: 20,
  maxThreadCount: 6,
  waitTime: 500,
  segment: 90,
  qualityRetry: 2,
  videoFormat: 'auto',
  recorderType: 'ffmpeg',
  recordRetryImmediately: true,
  debugLevel: 'none',
  bilibili: {
    quality: 20000,
    formatName: 'auto',
    codecName: 'auto',
    uid: '',
    cookie: '',
    useM3U8Proxy: false,
    segmentOnTitleChange: false,
    checkInterval: null,
    maxThreadCount: null,
    waitTime: null
  },
  douyin: {
    quality: 'origin',
    formatName: 'auto',
    cookie: '',
    doubleScreen: true,
    api: 'auto',
    cookieMode: 'all',
    checkInterval: null,
    maxThreadCount: null,
    waitTime: null
  },
  huya: {
    quality: 0,
    formatName: 'auto',
    source: 'auto',
    api: 'auto',
    checkInterval: null,
    maxThreadCount: null,
    waitTime: null
  }
}

export const RECORDER_LIMITS = {
  checkInterval: { min: 5, max: 3600 },
  maxThreadCount: { min: 1, max: 32 },
  waitTime: { min: 0, max: 60000 },
  segment: { min: 0, max: 1440 },
  qualityRetry: { min: -1, max: 20 }
} as const

const VIDEO_FORMATS = new Set(['auto', 'flv', 'ts', 'm4s', 'mp4', 'mkv'])
const DEBUG_LEVELS = new Set(['none', 'basic', 'verbose'])

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function optionalNum(v: unknown, min: number, max: number): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  return Math.min(max, Math.max(min, Math.round(n)))
}

function sanitizePlatform(raw: unknown, defaults: RecorderPlatformConfig): RecorderPlatformConfig {
  const src = isObj(raw) ? raw : {}
  const out: RecorderPlatformConfig = { ...defaults }
  for (const key of Object.keys(defaults) as Array<keyof RecorderPlatformConfig>) {
    const def = defaults[key]
    const val = src[key as string]
    if (key === 'checkInterval' || key === 'maxThreadCount' || key === 'waitTime') {
      out[key] = optionalNum(val, key === 'waitTime' ? 0 : key === 'maxThreadCount' ? 1 : 5, key === 'waitTime' ? 60000 : key === 'maxThreadCount' ? 32 : 3600)
    } else if (typeof def === 'boolean') {
      if (typeof val === 'boolean') (out as unknown as Record<string, unknown>)[key as string] = val
    } else if (typeof def === 'number') {
      if (typeof val === 'number' && Number.isFinite(val)) out[key as 'quality'] = val
      else if (typeof val === 'string' && val.trim() && Number.isFinite(Number(val))) out[key as 'quality'] = Number(val)
    } else if (typeof val === 'string') {
      (out as unknown as Record<string, unknown>)[key as string] = val
    }
  }
  return out
}

/** 规范化 recorder 配置块：只保留白名单字段，数值钳制到安全范围，未知字段丢弃。 */
export function sanitizeRecorderConfig(raw: unknown): RecorderConfig {
  const src = isObj(raw) ? raw : {}
  const str = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback)
  return {
    savePath: str(src.savePath, '').trim(),
    nameRule: str(src.nameRule, RECORDER_DEFAULTS.nameRule).trim() || RECORDER_DEFAULTS.nameRule,
    autoRecord: typeof src.autoRecord === 'boolean' ? src.autoRecord : RECORDER_DEFAULTS.autoRecord,
    quality: str(src.quality, RECORDER_DEFAULTS.quality) || RECORDER_DEFAULTS.quality,
    checkInterval: clampNum(src.checkInterval, RECORDER_DEFAULTS.checkInterval, RECORDER_LIMITS.checkInterval.min, RECORDER_LIMITS.checkInterval.max),
    maxThreadCount: clampNum(src.maxThreadCount, RECORDER_DEFAULTS.maxThreadCount, RECORDER_LIMITS.maxThreadCount.min, RECORDER_LIMITS.maxThreadCount.max),
    waitTime: clampNum(src.waitTime, RECORDER_DEFAULTS.waitTime, RECORDER_LIMITS.waitTime.min, RECORDER_LIMITS.waitTime.max),
    segment: clampNum(src.segment, RECORDER_DEFAULTS.segment, RECORDER_LIMITS.segment.min, RECORDER_LIMITS.segment.max),
    qualityRetry: clampNum(src.qualityRetry, RECORDER_DEFAULTS.qualityRetry, RECORDER_LIMITS.qualityRetry.min, RECORDER_LIMITS.qualityRetry.max),
    videoFormat: (VIDEO_FORMATS.has(str(src.videoFormat, '')) ? str(src.videoFormat, 'auto') : 'auto') as RecorderConfig['videoFormat'],
    recorderType: 'ffmpeg',
    recordRetryImmediately: typeof src.recordRetryImmediately === 'boolean' ? src.recordRetryImmediately : RECORDER_DEFAULTS.recordRetryImmediately,
    debugLevel: (DEBUG_LEVELS.has(str(src.debugLevel, '')) ? str(src.debugLevel, 'none') : 'none') as RecorderConfig['debugLevel'],
    bilibili: sanitizePlatform(src.bilibili, RECORDER_DEFAULTS.bilibili),
    douyin: sanitizePlatform(src.douyin, RECORDER_DEFAULTS.douyin),
    huya: sanitizePlatform(src.huya, RECORDER_DEFAULTS.huya)
  }
}

/** 日志/接口回显用的脱敏副本：Cookie 只保留长度提示，不暴露内容。 */
export function maskRecorderSecrets(config: RecorderConfig): RecorderConfig {
  const out = JSON.parse(JSON.stringify(config)) as RecorderConfig
  for (const key of ['bilibili', 'douyin', 'huya'] as const) {
    const cookie = out[key]?.cookie
    if (typeof cookie === 'string' && cookie) out[key].cookie = '***'
  }
  return out
}
