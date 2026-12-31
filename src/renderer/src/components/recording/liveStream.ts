// liveStream.ts - 直播流取址：直连 biliLive-tools 返回的原始直播地址（FLV/HLS），服务端 ffmpeg 转 HLS 只作兜底
import {
  RecordingRequestError,
  recRequest,
  resolveMediaUrl,
} from './recordingApi'

export type LiveProtocol = 'flv' | 'hls'

export interface LiveSource {
  url: string
  protocol: LiveProtocol
}

/** 按直播流地址判断播放器：.m3u8 走 hls.js，其余（FLV）走 mpegts.js。 */
export function detectLiveProtocol(url: string): LiveProtocol {
  const pathname = String(url || '').split('#')[0].split('?')[0].toLowerCase()
  return pathname.endsWith('.m3u8') ? 'hls' : 'flv'
}

/** 向录播服务要直播间的原始直播地址（biliLive-tools 原链接，不经过本地 ffmpeg 转封装）。 */
export async function requestRoomLiveSource(roomId: string): Promise<LiveSource> {
  const res = await recRequest<{ url?: string; protocol?: string }>(
    `/api/rooms/${encodeURIComponent(roomId)}/stream`,
    { method: 'POST' },
  )
  const url = res && typeof res.url === 'string' ? res.url : ''
  if (!url) throw new RecordingRequestError('拿不到直播流地址（可能没在直播）')
  const protocol: LiveProtocol =
    res.protocol === 'hls' || res.protocol === 'flv' ? res.protocol : detectLiveProtocol(url)
  return { url, protocol }
}

/** 兜底线路：让本地服务用 ffmpeg 转 HLS（延迟比直连高，只在直连播不出来时才用）。 */
export async function requestLegacyHlsLive(
  roomId: string,
  baseUrl: string,
): Promise<{ source: LiveSource; key: string }> {
  const res = await recRequest<{ url: string; key: string }>(
    `/api/rooms/${encodeURIComponent(roomId)}/live`,
    { method: 'POST' },
  )
  if (!res || !res.url) throw new RecordingRequestError('拿不到备用直播流地址')
  return {
    source: { url: resolveMediaUrl(baseUrl, res.url), protocol: 'hls' },
    key: res.key,
  }
}
