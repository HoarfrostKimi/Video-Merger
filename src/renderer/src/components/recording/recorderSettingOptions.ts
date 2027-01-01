// recorderSettingOptions.ts - 录播设置的中文选项表：把底层数值/代码翻译成看得懂的选项（录制设置页与房间编辑共用）
export interface PresetOption<T extends string | number = string | number> {
  value: T
  label: string
}

/** 多久检查一次主播是否开播（秒） */
export const CHECK_INTERVAL_OPTIONS: Array<PresetOption<number>> = [
  { value: 10, label: '每 10 秒检查一次 · 最灵敏（直播间少时用）' },
  { value: 20, label: '每 20 秒检查一次 · 推荐（默认）' },
  { value: 30, label: '每 30 秒检查一次 · 均衡' },
  { value: 60, label: '每 60 秒检查一次 · 省资源' },
  { value: 120, label: '每 2 分钟检查一次 · 最省资源（开播最多晚 2 分钟发现）' },
]

/** 同时检查开播状态的线程数 */
export const MAX_THREAD_OPTIONS: Array<PresetOption<number>> = [
  { value: 2, label: '2 个 · 省资源' },
  { value: 4, label: '4 个 · 轻量' },
  { value: 6, label: '6 个 · 推荐（默认）' },
  { value: 8, label: '8 个 · 直播间较多' },
  { value: 12, label: '12 个 · 直播间很多' },
]

/** 单个录像文件的分段时长（分钟，0=不分段） */
export const SEGMENT_OPTIONS: Array<PresetOption<number>> = [
  { value: 0, label: '不分段（整场录成一个文件）' },
  { value: 30, label: '每 30 分钟切一段' },
  { value: 60, label: '每 1 小时切一段' },
  { value: 90, label: '每 1.5 小时切一段（默认）' },
  { value: 120, label: '每 2 小时切一段' },
  { value: 180, label: '每 3 小时切一段' },
  { value: 240, label: '每 4 小时切一段' },
]

/** 拿不到指定画质时的重试次数（-1=始终只录指定画质） */
export const QUALITY_RETRY_OPTIONS: Array<PresetOption<number>> = [
  { value: 0, label: '不重试，直接录当前可用的画质' },
  { value: 1, label: '重试 1 次，仍没有就录较低画质' },
  { value: 2, label: '重试 2 次，仍没有就录较低画质（默认）' },
  { value: 3, label: '重试 3 次，仍没有就录较低画质' },
  { value: 5, label: '重试 5 次，仍没有就录较低画质' },
  { value: -1, label: '一直重试，只录设定画质（没有就不录）' },
]

/** 同时录制的直播间上限（0=不限制） */
export const MAX_CONCURRENT_OPTIONS: Array<PresetOption<number>> = [
  { value: 4, label: '最多同时录 4 路 · 省资源' },
  { value: 8, label: '最多同时录 8 路' },
  { value: 16, label: '最多同时录 16 路（默认）' },
  { value: 32, label: '最多同时录 32 路（直播间很多时）' },
  { value: 0, label: '不限制' },
]

/** 磁盘保护阈值（GB，0=关闭） */
export const MIN_FREE_DISK_OPTIONS: Array<PresetOption<number>> = [
  { value: 0, label: '不保护（磁盘写满才会出问题）' },
  { value: 5, label: '剩余不足 5 GB 时暂停开录（默认）' },
  { value: 10, label: '剩余不足 10 GB 时暂停开录' },
  { value: 20, label: '剩余不足 20 GB 时暂停开录' },
  { value: 50, label: '剩余不足 50 GB 时暂停开录' },
  { value: 100, label: '剩余不足 100 GB 时暂停开录' },
]

/** 哔哩哔哩画质（qn 代码，按清晰度从高到低） */
export const BILI_QUALITY_OPTIONS: Array<PresetOption<number>> = [
  { value: 30000, label: '杜比 · 最高' },
  { value: 25000, label: '原画 2K 高帧率' },
  { value: 20000, label: '4K 原画 · 推荐（默认）' },
  { value: 15000, label: '原画 2K' },
  { value: 10000, label: '原画 1080P 高码率' },
  { value: 400, label: '蓝光 1080P' },
  { value: 250, label: '超清 720P' },
  { value: 150, label: '高清' },
  { value: 80, label: '流畅 · 最省流量' },
]

/** 哔哩哔哩拉流格式 */
export const BILI_FORMAT_OPTIONS: Array<PresetOption<string>> = [
  { value: 'auto', label: '自动 · 推荐（默认）' },
  { value: 'flv_only', label: '仅 FLV（兼容性最好）' },
  { value: 'hls', label: 'HLS 优先（TS 流）' },
  { value: 'hls_only', label: '仅 HLS（TS 流）' },
  { value: 'fmp4', label: 'fMP4 优先（新格式）' },
  { value: 'fmp4_only', label: '仅 fMP4（新格式）' },
]

/** 抖音画质 */
export const DOUYIN_QUALITY_OPTIONS: Array<PresetOption<string>> = [
  { value: 'origin', label: '原画 · 推荐（默认）' },
  { value: 'real_origin', label: '真原画（原始流）' },
  { value: 'uhd', label: '蓝光' },
  { value: 'hd', label: '超清' },
  { value: 'sd', label: '高清' },
  { value: 'ld', label: '标清' },
  { value: 'ao', label: '仅音频' },
]

/** 虎牙画质（码率档位，-1=不指定画质） */
export const HUYA_QUALITY_OPTIONS: Array<PresetOption<number>> = [
  { value: 0, label: '原画 · 推荐（默认）' },
  { value: 20000, label: '4K' },
  { value: 14100, label: '2K HDR' },
  { value: 14000, label: '2K' },
  { value: 10000, label: '蓝光 10M' },
  { value: 8000, label: '蓝光 8M' },
  { value: 4200, label: 'HDR 10M' },
  { value: 4000, label: '蓝光 4M' },
  { value: 2000, label: '超清' },
  { value: 500, label: '流畅' },
  { value: -1, label: '自动（不指定画质）' },
]

/** 虎牙拉流格式 */
export const HUYA_FORMAT_OPTIONS: Array<PresetOption<string>> = [
  { value: 'auto', label: '自动 · FLV 优先（默认）' },
  { value: 'flv_only', label: '仅 FLV' },
  { value: 'hls', label: 'HLS 优先' },
  { value: 'hls_only', label: '仅 HLS' },
]

/** 斗鱼画质（档位代码） */
export const DOUYU_QUALITY_OPTIONS: Array<PresetOption<number>> = [
  { value: 0, label: '原画 · 推荐（默认）' },
  { value: 8, label: '蓝光 8M' },
  { value: 4, label: '蓝光 4M' },
  { value: 3, label: '超清' },
  { value: 2, label: '高清' },
]

/** TikTok 画质 */
export const TIKTOK_QUALITY_OPTIONS: Array<PresetOption<string>> = [
  { value: 'origin', label: '原画 · 推荐（默认）' },
  { value: 'uhd', label: '蓝光' },
  { value: 'hd', label: '超清' },
  { value: 'sd', label: '高清' },
  { value: 'ld', label: '标清' },
  { value: 'ao', label: '仅音频' },
]

/** 当前值不在预设里时追加一项「当前设置」，保证旧配置不会因为改下拉而被悄悄改掉 */
export function withCurrentOption<T extends string | number>(
  options: Array<PresetOption<T>>,
  current: T | null | undefined,
  describe?: (value: T) => string
): Array<PresetOption<T>> {
  if (current === null || current === undefined || String(current) === '') return options
  if (options.some((o) => String(o.value) === String(current))) return options
  return [...options, { value: current, label: `当前设置：${describe ? describe(current) : String(current)}` }]
}

/** 按直播间所属平台挑选画质选项；未知平台返回空数组（只能跟随全局） */
export function qualityOptionsForPlatform(
  platform?: string,
  providerId?: string
): Array<PresetOption<string | number>> {
  const key = `${platform || ''} ${providerId || ''}`.toLowerCase()
  if (key.includes('bili')) return BILI_QUALITY_OPTIONS
  if (key.includes('douyin')) return DOUYIN_QUALITY_OPTIONS
  if (key.includes('huya')) return HUYA_QUALITY_OPTIONS
  if (key.includes('douyu')) return DOUYU_QUALITY_OPTIONS
  if (key.includes('tiktok')) return TIKTOK_QUALITY_OPTIONS
  return []
}
