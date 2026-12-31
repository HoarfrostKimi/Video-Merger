// resolve.js - 把全局录制配置 + 房间级覆写解析成各平台 recorder 实例需要的完整配置
// 逻辑参考 biliLive-tools packages/shared/src/recorder/config.ts，去掉弹幕/上传/通知等无关字段。

const PLATFORM_CONFIG_KEY = {
  Bilibili: 'bilibili',
  DouYin: 'douyin',
  HuYa: 'huya'
};

const SUPPORTED_PROVIDERS = new Set(Object.keys(PLATFORM_CONFIG_KEY));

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
      case 'quality':
        if (pkey === 'bilibili' || pkey === 'douyin') return pconf.quality ?? globalConfig.quality;
        if (pkey === 'huya') return pconf.quality ?? 0;
        return globalConfig.quality;
      case 'formatName':
        if (pkey === 'bilibili' || pkey === 'douyin' || pkey === 'huya') return pconf.formatName || 'auto';
        return 'auto';
      case 'codecName':
        if (pkey === 'bilibili') return pconf.codecName || 'auto';
        return 'auto';
      case 'source':
        return pconf.source || 'auto';
      case 'api':
        return pconf.api || 'auto';
      case 'cookie':
        // 房间显式配置了非空 cookie 时优先用房间自己的；否则回落平台全局
        if (typeof room.cookie === 'string' && room.cookie.trim()) return room.cookie.trim();
        return typeof pconf.cookie === 'string' ? pconf.cookie.trim() : '';
      case 'cookieMode':
        return pconf.cookieMode || 'all';
      case 'doubleScreen':
        return pconf.doubleScreen !== false;
      case 'customHost':
        return pkey === 'bilibili' ? pconf.customHost || undefined : undefined;
      case 'useM3U8Proxy':
        // 无头引擎不提供 m3u8 反代端点，固定关闭，避免把录制地址改写到不存在的路由
        return false;
      case 'segmentOnTitleChange':
        return false;
      case 'uid':
        if (pkey === 'bilibili') return pconf.uid || room.uid || '';
        return room.uid || '';
      case 'qualityRetry':
        return room.qualityRetry !== undefined && room.qualityRetry !== null ? Number(room.qualityRetry) : globalConfig.qualityRetry;
      default:
        return room[key] !== undefined ? room[key] : globalConfig[key];
    }
  };

  const quality = getValue('quality');
  const formatName = getValue('formatName') || 'auto';
  const uid = getValue('uid');
  let auth;
  if (providerId === 'Bilibili' || providerId === 'DouYin') {
    auth = getValue('cookie') || undefined;
  }

  let formatPriorities;
  if (providerId === 'DouYin' || providerId === 'HuYa') {
    formatPriorities = formatPrioritiesOf(formatName);
  }

  let sourcePriorities = [];
  if (providerId === 'HuYa') {
    const source = getValue('source');
    if (source && source !== 'auto') sourcePriorities = [source];
  }

  const segmentRaw = room.segment !== undefined && room.segment !== null ? room.segment : globalConfig.segment;
  const segment = Number.isFinite(Number(segmentRaw)) ? Math.max(0, Math.round(Number(segmentRaw))) : 90;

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
    recorderType: 'ffmpeg',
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
    proxy: undefined,
    onlyAudio: room.onlyAudio === true,
    // 以下字段录制器仍会读取，固定为“不录弹幕/不附加处理”的精简值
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

/** 房间配置里允许通过 API 修改/持久化的字段白名单（去掉已移除功能相关的字段） */
export const ROOM_PATCH_KEYS = [
  'providerId',
  'channelId',
  'remarks',
  'disableAutoCheck',
  'quality',
  'segment',
  'qualityRetry',
  'videoFormat',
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
    const n = Number(out.segment);
    out.segment = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 90;
  }
  if (out.qualityRetry !== undefined) {
    const n = Number(out.qualityRetry);
    out.qualityRetry = Number.isFinite(n) ? n : 0;
  }
  if (out.extra !== undefined && (!out.extra || typeof out.extra !== 'object' || Array.isArray(out.extra))) {
    delete out.extra;
  }
  return out;
}
