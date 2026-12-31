// resolve.js - 把全局录制配置 + 房间级覆写解析成各平台 recorder 实例需要的完整配置
// 逻辑对齐 上游 packages/shared/src/recorder/config.ts（全平台版），按之前约定固定不录弹幕/不附加额外产物。

const PLATFORM_CONFIG_KEY = {
  Bilibili: 'bilibili',
  DouYin: 'douyin',
  HuYa: 'huya',
  DouYu: 'douyu',
  XHS: 'xhs',
  TikTok: 'tiktok'
};

const SUPPORTED_PROVIDERS = new Set(Object.keys(PLATFORM_CONFIG_KEY));
const RECORDER_TYPES = new Set(['ffmpeg', 'bililive', 'mesio', 'auto']);

export function isSupportedProvider(providerId) {
  return SUPPORTED_PROVIDERS.has(providerId);
}

function formatPrioritiesOf(formatName) {
  if (formatName === 'flv_only') return ['flv'];
  if (formatName === 'hls') return ['hls', 'flv'];
  if (formatName === 'hls_only') return ['hls'];
  return ['flv', 'hls'];
}

/**
 * @param {object} globalConfig 已规范化的 recorder 配置（含各平台块与默认值）
 * @param {object} room rooms.json 中的房间配置
 */
export function resolveRoomConfig(globalConfig, room) {
  const providerId = room?.providerId;
  if (!isSupportedProvider(providerId)) return null;
  const pkey = PLATFORM_CONFIG_KEY[providerId];
  const pconf = globalConfig[pkey] || {};
  const noGlobal = new Set(Array.isArray(room.noGlobalFollowFields) ? room.noGlobalFollowFields : []);

  const getValue = (key) => {
    if (noGlobal.has(key) && room[key] !== undefined) return room[key];
    switch (key) {
      case 'uid':
        if (pkey === 'bilibili' || pkey === 'douyu') return pconf.uid || room.uid || '';
        return room.uid || '';
      case 'useM3U8Proxy':
        // 无头引擎不提供 m3u8 反代端点，固定关闭，避免把录制地址改写到不存在的路由
        return false;
      case 'formatName':
        if (pkey === 'bilibili' || pkey === 'huya' || pkey === 'douyin' || pkey === 'tiktok') {
          return pconf.formatName || 'auto';
        }
        return 'auto';
      case 'quality':
        // 房间级显式画质覆写优先（rooms.json 中非空值）；空/未设则跟随平台/全局
        if (room.quality !== undefined && room.quality !== null && room.quality !== '') return room.quality;
        if (pkey === 'bilibili' || pkey === 'douyin' || pkey === 'tiktok') return pconf.quality ?? globalConfig.quality;
        if (pkey === 'huya' || pkey === 'douyu') return pconf.quality ?? 0;
        return globalConfig.quality;
      case 'codecName':
        if (pkey === 'bilibili' || pkey === 'douyu' || pkey === 'tiktok') return pconf.codecName || 'auto';
        return 'auto';
      case 'qualityRetry':
        return globalConfig.qualityRetry;
      case 'source':
        return pconf.source || 'auto';
      case 'cookie':
        // 房间显式配置了非空 cookie 时优先用房间自己的；否则回落平台全局
        if (typeof room.cookie === 'string' && room.cookie.trim()) return room.cookie.trim();
        return typeof pconf.cookie === 'string' ? pconf.cookie.trim() : '';
      case 'cookieMode':
        return pconf.cookieMode || 'all';
      case 'recorderType':
        // 房间级引擎覆写：合法值生效，空/非法/未设回落到全局引擎
        if (room.recorderType && RECORDER_TYPES.has(room.recorderType)) return room.recorderType;
        return RECORDER_TYPES.has(globalConfig.recorderType) ? globalConfig.recorderType : 'ffmpeg';
      case 'doubleScreen':
        return pkey === 'douyin' ? pconf.doubleScreen !== false : undefined;
      case 'proxy':
        return pkey === 'tiktok' ? pconf.proxy || undefined : undefined;
      case 'api':
        if (pkey === 'douyin' || pkey === 'huya' || pkey === 'douyu' || pkey === 'tiktok') return pconf.api || 'auto';
        return 'auto';
      case 'customHost':
        return pkey === 'bilibili' ? pconf.customHost || undefined : undefined;
      case 'segmentOnTitleChange':
        return false;
      default:
        return room[key] !== undefined ? room[key] : globalConfig[key];
    }
  };

  const quality = getValue('quality');
  const formatName = getValue('formatName') || 'auto';
  let uid = getValue('uid');
  if (pkey !== 'bilibili' && pkey !== 'douyu') uid = room.uid || uid;

  let auth;
  if (providerId === 'Bilibili' || providerId === 'DouYin' || providerId === 'DouYu' || providerId === 'XHS' || providerId === 'TikTok') {
    auth = getValue('cookie') || undefined;
  }

  let formatPriorities;
  if (providerId === 'DouYin' || providerId === 'HuYa' || providerId === 'TikTok') {
    formatPriorities = formatPrioritiesOf(formatName);
  }

  let sourcePriorities = [];
  if (providerId === 'HuYa') {
    const source = room.source !== undefined && noGlobal.has('source') ? room.source : pconf.source;
    if (source && source !== 'auto') sourcePriorities = [source];
    else if (Array.isArray(room.sourcePriorities)) sourcePriorities = room.sourcePriorities;
  }

  const segmentRaw = room.segment !== undefined && room.segment !== null ? room.segment : globalConfig.segment;
  const segment = Number.isFinite(Number(segmentRaw)) ? Math.max(0, Math.round(Number(segmentRaw))) : 90;
  const rawType = getValue('recorderType');
  const recorderType = RECORDER_TYPES.has(rawType) ? rawType : 'ffmpeg';

  return {
    ...room,
    providerId,
    channelId: String(room.channelId),
    remarks: room.remarks || '',
    disableAutoCheck: !!room.disableAutoCheck,
    extra: room.extra && typeof room.extra === 'object' ? room.extra : {},
    quality,
    line: undefined,
    segment,
    uid: uid === '' ? undefined : uid,
    qualityRetry: getValue('qualityRetry'),
    videoFormat: globalConfig.videoFormat || 'auto',
    debugLevel: globalConfig.debugLevel || 'none',
    recorderType,
    auth,
    cookieMode: getValue('cookieMode'),
    useM3U8Proxy: false,
    customHost: getValue('customHost'),
    segmentOnTitleChange: false,
    useServerTimestamp: true,
    formatName,
    codecName: getValue('codecName') || 'auto',
    source: getValue('source') || 'auto',
    formatPriorities,
    doubleScreen: getValue('doubleScreen'),
    sourcePriorities,
    api: getValue('api') || 'auto',
    proxy: getValue('proxy'),
    onlyAudio: room.onlyAudio === true,
    // 以下字段录制器仍会读取，固定为“不录弹幕/不附加产物”的精简值
    disableProvideCommentsWhenRecording: true,
    saveGiftDanma: false,
    saveSCDanma: false,
    saveCover: false,
    convert2Mp4: false,
    saveDanmaStats2DB: false,
    sendToWebhook: false,
    liveStartNotification: false,
    chargeLiveNotification: false,
    liveEndNotification: false,
    titleKeywords: '',
    handleTime: null,
    m3u8ProxyUrl: undefined
  };
}

/** 房间配置里允许通过 API 修改/持久化的字段白名单 */
export const ROOM_PATCH_KEYS = [
  'providerId',
  'channelId',
  'remarks',
  'disableAutoCheck',
  'quality',
  'segment',
  'qualityRetry',
  'videoFormat',
  'recorderType',
  'debugLevel',
  'formatName',
  'codecName',
  'source',
  'api',
  'uid',
  'cookie',
  'cookieMode',
  'doubleScreen',
  'customHost',
  'useM3U8Proxy',
  'proxy',
  'noGlobalFollowFields',
  'streamPriorities',
  'sourcePriorities',
  'onlyAudio',
  'extra',
  'weight'
];

export function pickRoomFields(input, { allowIdentity = true } = {}) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const key of ROOM_PATCH_KEYS) {
    if (key === 'providerId' || key === 'channelId') {
      if (!allowIdentity) continue;
    }
    if (input[key] !== undefined) out[key] = input[key];
  }
  if (out.channelId !== undefined) out.channelId = String(out.channelId);
  if (out.disableAutoCheck !== undefined) out.disableAutoCheck = !!out.disableAutoCheck;
  if (out.segment !== undefined) {
    // null / 空字符串表示「跟随全局分段」，保留为 null 由 resolveRoomConfig 回落全局
    if (out.segment === null || out.segment === '') {
      out.segment = null;
    } else {
      const n = Number(out.segment);
      out.segment = Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
    }
  }
  if (out.qualityRetry !== undefined) {
    const n = Number(out.qualityRetry);
    out.qualityRetry = Number.isFinite(n) ? n : 0;
  }
  if (out.recorderType !== undefined) {
    // null / 空字符串表示「跟随全局引擎」；非法值忽略
    if (out.recorderType === null || out.recorderType === '') out.recorderType = null;
    else if (!RECORDER_TYPES.has(out.recorderType)) delete out.recorderType;
  }
  if (out.extra !== undefined && (!out.extra || typeof out.extra !== 'object' || Array.isArray(out.extra))) {
    delete out.extra;
  }
  return out;
}
