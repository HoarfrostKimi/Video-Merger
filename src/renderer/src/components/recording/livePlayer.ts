// livePlayer.ts - 直播流播放器接入：原始 FLV 直播流用 mpegts.js 直连（低延迟），HLS 用 hls.js；直连播不出来再兜底服务端 HLS
import Hls from 'hls.js'
import mpegts from 'mpegts.js'
import {
  formatApiError,
  recRequest,
} from './recordingApi'
import {
  requestLegacyHlsLive,
  requestRoomLiveSource,
  type LiveSource,
} from './liveStream'

export type LiveFatalKind = 'network' | 'media'

export interface LivePlayerCallbacks {
  /** 播放器已拿到流信息，可以开始播放 / 收起加载遮罩 */
  onReady: () => void
  /** 无法继续播放（kind 区分网络与解码） */
  onFatal: (kind: LiveFatalKind, message: string) => void
}

export interface LivePlayerHandle {
  destroy: () => void
}

const HLS_OPTIONS = {
  lowLatencyMode: false,
  enableWorker: true,
  backBufferLength: 30,
  liveSyncDurationCount: 3,
  liveMaxLatencyDurationCount: 8,
  maxBufferLength: 15,
  maxMaxBufferLength: 30,
  manifestLoadingTimeOut: 8000,
  manifestLoadingMaxRetry: 3,
  manifestLoadingRetryDelay: 500,
}

const MPEGTS_OPTIONS = {
  enableWorker: true,
  // 直播直连要的是低延迟：关掉 IO 攒包缓冲，并让播放器追着直播沿跑
  enableStashBuffer: false,
  stashInitialSize: 128,
  lazyLoad: false,
  liveBufferLatencyChasing: true,
  liveBufferLatencyMaxLatency: 1.5,
  liveBufferLatencyMinRemain: 0.3,
}

function attachHls(video: HTMLVideoElement, url: string, cb: LivePlayerCallbacks): LivePlayerHandle {
  let disposed = false
  let hls: Hls | null = null
  let netRetry = 0
  let mediaRecoverAt = 0
  let retryTimer = 0

  const fail = (kind: LiveFatalKind, message: string): void => {
    if (!disposed) cb.onFatal(kind, message)
  }

  if (Hls.isSupported()) {
    const instance = new Hls(HLS_OPTIONS)
    hls = instance
    instance.on(Hls.Events.MANIFEST_PARSED, () => {
      if (!disposed) cb.onReady()
    })
    instance.on(Hls.Events.ERROR, (_event, data) => {
      if (disposed || !data.fatal) return
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        if (netRetry < 2) {
          netRetry += 1
          retryTimer = window.setTimeout(() => {
            if (!disposed && hls === instance) instance.startLoad()
          }, 600 * netRetry)
        } else {
          fail('network', '直播流中断')
        }
        return
      }
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        const now = Date.now()
        if (now - mediaRecoverAt > 5000) {
          mediaRecoverAt = now
          instance.recoverMediaError()
        } else {
          fail('media', '画面解码异常')
        }
        return
      }
      fail('media', `播放出错：${data.details || '未知错误'}`)
    })
    instance.loadSource(url)
    instance.attachMedia(video)
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = url
    cb.onReady()
  } else {
    fail('media', '当前环境不支持 HLS 播放')
  }

  return {
    destroy: (): void => {
      disposed = true
      if (retryTimer) window.clearTimeout(retryTimer)
      retryTimer = 0
      if (hls) {
        try { hls.destroy() } catch { /* ignore */ }
        hls = null
      }
    },
  }
}

function attachFlv(video: HTMLVideoElement, url: string, cb: LivePlayerCallbacks): LivePlayerHandle {
  if (!mpegts.isSupported()) {
    cb.onFatal('media', '当前环境不支持 FLV 直播播放')
    return { destroy: (): void => undefined }
  }

  let disposed = false
  let active: ReturnType<typeof mpegts.createPlayer>
  try {
    active = mpegts.createPlayer({ type: 'flv', isLive: true, cors: true, url }, MPEGTS_OPTIONS)
  } catch (e) {
    cb.onFatal('media', formatApiError(e, '初始化直播播放器失败'))
    return { destroy: (): void => undefined }
  }

  active.on(mpegts.Events.MEDIA_INFO, () => {
    if (!disposed) cb.onReady()
  })
  active.on(mpegts.Events.ERROR, (type: string) => {
    if (disposed) return
    const network = type === mpegts.ErrorTypes.NETWORK_ERROR
    cb.onFatal(network ? 'network' : 'media', network ? '直播流连接中断' : '直播画面解码异常')
  })

  try {
    active.attachMediaElement(video)
    active.load()
    const playPromise = active.play()
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => { /* 自动播放被拦截时由用户手动点播放 */ })
    }
  } catch (e) {
    if (!disposed) cb.onFatal('media', formatApiError(e, '启动直播播放失败'))
  }

  return {
    destroy: (): void => {
      disposed = true
      try { active.pause() } catch { /* ignore */ }
      try { active.unload() } catch { /* ignore */ }
      try { active.detachMediaElement() } catch { /* ignore */ }
      try { active.destroy() } catch { /* ignore */ }
    },
  }
}

/** 把一条直播流（FLV 或 HLS）接到 video 元素上，返回可销毁的句柄。 */
export function attachLivePlayer(
  video: HTMLVideoElement,
  source: LiveSource,
  cb: LivePlayerCallbacks,
): LivePlayerHandle {
  return source.protocol === 'flv'
    ? attachFlv(video, source.url, cb)
    : attachHls(video, source.url, cb)
}

export interface RoomLivePlaybackOptions {
  video: HTMLVideoElement
  baseUrl: string
  roomId: string
  onReady: () => void
  onFatal: (kind: LiveFatalKind, message: string) => void
  /** 直连失败、切到服务端 HLS 兜底时通知（可选提示） */
  onFallback?: () => void
}

export interface RoomLivePlaybackHandle {
  destroy: () => void
}

/**
 * 直播间直播流完整会话：先直连原始直播链接（FLV 用 mpegts.js 低延迟播放），
 * 直连播不出来（跨域/编码不兼容/链接失效等）时自动兜底一次服务端 ffmpeg HLS。
 */
export function startRoomLivePlayback(opts: RoomLivePlaybackOptions): RoomLivePlaybackHandle {
  let destroyed = false
  let current: LivePlayerHandle | null = null
  let fallbackKey: string | null = null
  let fellBack = false

  const stopHlsKey = (key: string | null): void => {
    if (!key) return
    void recRequest(`/api/hls/${encodeURIComponent(key)}/stop`, { method: 'POST' }).catch(() => undefined)
  }

  function attach(source: LiveSource, viaFallback: boolean): void {
    if (destroyed) return
    current = attachLivePlayer(opts.video, source, {
      onReady: () => {
        if (!destroyed) opts.onReady()
      },
      onFatal: (kind, message) => {
        if (destroyed) return
        if (!viaFallback) {
          current?.destroy()
          current = null
          void fallbackToHls(kind, message)
          return
        }
        opts.onFatal(kind, message)
      },
    })
  }

  async function fallbackToHls(kind: LiveFatalKind, message: string): Promise<void> {
    if (destroyed) return
    if (fellBack) {
      opts.onFatal(kind, message)
      return
    }
    fellBack = true
    opts.onFallback?.()
    try {
      const res = await requestLegacyHlsLive(opts.roomId, opts.baseUrl)
      if (destroyed) {
        stopHlsKey(res.key)
        return
      }
      fallbackKey = res.key
      attach(res.source, true)
    } catch (e) {
      if (!destroyed) opts.onFatal(kind, formatApiError(e, message))
    }
  }

  void (async () => {
    let source: LiveSource
    try {
      source = await requestRoomLiveSource(opts.roomId)
    } catch (e) {
      if (!destroyed) opts.onFatal('network', formatApiError(e, '无法获取直播流'))
      return
    }
    if (destroyed) return
    attach(source, false)
  })()

  return {
    destroy: (): void => {
      destroyed = true
      if (current) {
        current.destroy()
        current = null
      }
      stopHlsKey(fallbackKey)
      fallbackKey = null
    },
  }
}
