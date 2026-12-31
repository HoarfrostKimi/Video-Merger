// config.js - 录播引擎配置：默认值、读取 App config.json 的 recorder 块、规范化与平台差异处理
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_NAME_RULE = '{platform}/{owner}/{year}-{month}-{date} {hour}-{min}-{sec}-{ms} {title}';

export const DEFAULT_RECORDER_CONFIG = {
  savePath: '',
  nameRule: DEFAULT_NAME_RULE,
  autoRecord: true,
  quality: 'highest',
  checkInterval: 20,
  maxThreadCount: 6,
  waitTime: 500,
  segment: 90,
  qualityRetry: 2,
  videoFormat: 'auto',
  recorderType: 'bililive',
  maxConcurrentRecordings: 16,
  minFreeDiskGb: 5,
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
  },
  douyu: {
    quality: 0,
    source: 'auto',
    codecName: 'auto',
    api: 'auto',
    uid: '',
    cookie: '',
    checkInterval: null,
    maxThreadCount: null,
    waitTime: null
  },
  xhs: {
    cookie: '',
    checkInterval: null,
    maxThreadCount: null,
    waitTime: null
  },
  tiktok: {
    quality: 'origin',
    formatName: 'auto',
    codecName: 'hevc',
    cookie: '',
    api: 'auto',
    proxy: '',
    checkInterval: null,
    maxThreadCount: null,
    waitTime: null
  }
};

export const SUPPORTED_PLATFORM_KEYS = ['bilibili', 'douyin', 'huya', 'douyu', 'xhs', 'tiktok'];

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const numOr = (v, d, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.min(max, Math.max(min, n));
};
const strOr = (v, d) => (typeof v === 'string' ? v : d);

function normalizePlatform(raw, defaults) {
  const src = isObj(raw) ? raw : {};
  const out = { ...defaults };
  for (const key of Object.keys(defaults)) {
    if (key === 'checkInterval' || key === 'maxThreadCount' || key === 'waitTime') {
      const v = src[key];
      out[key] = v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
    } else if (key === 'doubleScreen' || key === 'useM3U8Proxy' || key === 'segmentOnTitleChange') {
      if (typeof src[key] === 'boolean') out[key] = src[key];
    } else if (key === 'quality') {
      if (typeof defaults[key] === 'number') {
        if (src[key] !== undefined && src[key] !== null && Number.isFinite(Number(src[key]))) out[key] = Number(src[key]);
      } else if (typeof src[key] === 'string' && src[key]) {
        out[key] = src[key];
      } else if (typeof src[key] === 'number' && Number.isFinite(src[key])) {
        out[key] = String(src[key]);
      }
    } else if (typeof src[key] === 'string') {
      out[key] = src[key];
    }
  }
  return out;
}

/** 规范化 App config.json 中的 recorder 块（只保留录制核心字段，未知字段丢弃）。 */
export function normalizeRecorderConfig(raw) {
  const src = isObj(raw) ? raw : {};
  return {
    savePath: strOr(src.savePath, '').trim(),
    nameRule: strOr(src.nameRule, DEFAULT_NAME_RULE).trim() || DEFAULT_NAME_RULE,
    autoRecord: src.autoRecord !== false,
    quality: strOr(src.quality, 'highest') || 'highest',
    checkInterval: numOr(src.checkInterval, 20, 5, 3600),
    maxThreadCount: Math.round(numOr(src.maxThreadCount, 6, 1, 32)),
    waitTime: Math.round(numOr(src.waitTime, 500, 0, 60000)),
    segment: Math.round(numOr(src.segment, 90, 0, 1440)),
    qualityRetry: Math.round(numOr(src.qualityRetry, 2, -1, 20)),
    videoFormat: ['auto', 'flv', 'ts', 'm4s', 'mp4', 'mkv'].includes(src.videoFormat) ? src.videoFormat : 'auto',
    // 完整录制后端支持三种下载器：ffmpeg / bililive（BililiveRecorder.Cli）/ mesio
    // 未配置时沿用默认（与 src/shared/recorderConfig.ts 的 RECORDER_DEFAULTS 保持一致）
    recorderType: src.recorderType === undefined
      ? DEFAULT_RECORDER_CONFIG.recorderType
      : ['ffmpeg', 'bililive', 'mesio', 'auto'].includes(src.recorderType) ? src.recorderType : 'ffmpeg',
    maxConcurrentRecordings: Math.round(numOr(src.maxConcurrentRecordings, 16, 0, 64)),
    minFreeDiskGb: Math.round(numOr(src.minFreeDiskGb, 5, 0, 1024)),
    recordRetryImmediately: src.recordRetryImmediately !== false,
    debugLevel: ['none', 'basic', 'verbose'].includes(src.debugLevel) ? src.debugLevel : 'none',
    bilibili: normalizePlatform(src.bilibili, DEFAULT_RECORDER_CONFIG.bilibili),
    douyin: normalizePlatform(src.douyin, DEFAULT_RECORDER_CONFIG.douyin),
    huya: normalizePlatform(src.huya, DEFAULT_RECORDER_CONFIG.huya),
    douyu: normalizePlatform(src.douyu, DEFAULT_RECORDER_CONFIG.douyu),
    xhs: normalizePlatform(src.xhs, DEFAULT_RECORDER_CONFIG.xhs),
    tiktok: normalizePlatform(src.tiktok, DEFAULT_RECORDER_CONFIG.tiktok)
  };
}

/** 读取录播 Cookie 密钥文件（userData/recorder/secrets.json）；不存在/损坏返回空结构 */
export function readRecorderSecrets(secretsPath) {
  const empty = { platformCookies: {}, roomCookies: {} };
  if (!secretsPath) return empty;
  try {
    const raw = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
    const clean = (value, allow) => {
      const out = {};
      if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
      for (const [k, v] of Object.entries(value)) {
        if (typeof v !== 'string') continue;
        const t = v.trim();
        if (!t || t === '***') continue;
        if (allow && !allow(k)) continue;
        out[k] = t;
      }
      return out;
    };
    return {
      platformCookies: clean(raw.platformCookies, (k) => SUPPORTED_PLATFORM_KEYS.includes(k)),
      roomCookies: clean(raw.roomCookies, (k) => k.includes('|'))
    };
  } catch {
    return empty;
  }
}

/** 把密钥文件里的平台 Cookie 合并进规范化后的 recorder 配置（只补空值；配置文件里显式明文优先） */
export function applySecretCookies(recorderCfg, secrets) {
  if (!recorderCfg || !secrets) return recorderCfg;
  for (const key of SUPPORTED_PLATFORM_KEYS) {
    const secret = secrets.platformCookies && secrets.platformCookies[key];
    if (!secret) continue;
    const pconf = recorderCfg[key];
    if (!pconf || typeof pconf !== 'object') continue;
    if (typeof pconf.cookie === 'string' && pconf.cookie.trim()) continue;
    pconf.cookie = secret;
  }
  return recorderCfg;
}

/** 读取 App config.json（只读，不写回；主进程是唯一写者）。 */
export function readAppConfig(appConfigPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(appConfigPath, 'utf8'));
    return isObj(raw) ? raw : {};
  } catch {
    return {};
  }
}

/**
 * 从 App 配置解析出生效的录制配置。
 * savePath 为空时沿用 App 的第一个输入目录（与“录制目录沿用工作台输入目录”约定一致）。
 */
export function resolveRecorderConfigFromApp(appConfig) {
  const rawRecorder = isObj(appConfig?.recorder) ? appConfig.recorder : {};
  const recorder = normalizeRecorderConfig(rawRecorder);
  let savePath = recorder.savePath;
  if (!savePath) {
    const folders = Array.isArray(appConfig?.inputFolders)
      ? appConfig.inputFolders.filter((p) => typeof p === 'string' && p.trim())
      : [];
    if (folders.length) savePath = folders[0].trim();
    else if (typeof appConfig?.inputFolder === 'string' && appConfig.inputFolder.trim()) savePath = appConfig.inputFolder.trim();
  }
  if (!savePath) savePath = path.join(process.cwd(), 'records');
  recorder.savePath = savePath;
  // 平台级检查配置：null 回落到全局
  for (const p of SUPPORTED_PLATFORM_KEYS) {
    const cf = recorder[p];
    if (cf.checkInterval == null) cf.checkInterval = recorder.checkInterval;
    if (cf.maxThreadCount == null) cf.maxThreadCount = recorder.maxThreadCount;
    if (cf.waitTime == null) cf.waitTime = recorder.waitTime;
  }
  return recorder;
}
