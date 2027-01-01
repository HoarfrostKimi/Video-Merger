// useVideoPreview.ts - 录像回放页内预览：点播转封装轮询 / 跟录 / 直播流（直连原始直播链接）切换、断流自动重试与临时 HLS 会话清理
import { useCallback, useEffect, useRef, useState } from 'react'
import { message } from 'antd'
import type { PreviewFatalKind } from './VideoPreviewPlayer'
import {
  formatApiError,
  recRequest,
  resolveMediaUrl,
  type RecordingPlayResult,
  type RecordingRoom,
  type RecordingSegmentPlaylist,
  type RecordingVideo,
} from './recordingApi'
import { requestRoomLiveSource } from './liveStream'

export type VideoPreviewMode = 'live' | 'follow' | 'vod'

export interface VideoPreviewState {
  mediaKey: string
  video: RecordingVideo
  mode: VideoPreviewMode
  url: string | null
  isHls: boolean
  /** 直播模式：true 表示 FLV 原始直播流（mpegts.js 直连播放） */
  isFlv?: boolean
  /** 分段秒开清单：存在时播放器走逐段直读，不等待整场转封装 */
  playlist?: RecordingSegmentPlaylist | null
  /** 整场 MP4 下载地址（仅转封装就绪后可用） */
  downloadUrl?: string | null
  loading: boolean
  loadingText: string
  error: string
  notice: string
  reloadToken: number
  stopKey: string | null
  remuxFailed: boolean
}

interface UseVideoPreviewOptions {
  baseUrl: string
  rooms: RecordingRoom[]
}

export interface VideoPreviewController {
  preview: VideoPreviewState | null
  activeId: string | null
  playMode: (video: RecordingVideo, mode: VideoPreviewMode, resetRetries?: boolean) => Promise<void>
  openVideo: (video: RecordingVideo) => void
  closePreview: () => void
  handleFatal: (kind: PreviewFatalKind) => void
  handleRetryPreview: () => void
}

export function useVideoPreview({ baseUrl, rooms }: UseVideoPreviewOptions): VideoPreviewController {
  const [preview, setPreview] = useState<VideoPreviewState | null>(null)
  const [activeId, setActiveId] = useState<string | null>(null)

  const seqRef = useRef(0)
  const stopKeyRef = useRef<string | null>(null)
  const retryCountRef = useRef(0)
  // 直连原始直播流失败后，本轮预览改用服务端 ffmpeg 转 HLS 兜底（手动重新点直播会复位）
  const legacyLiveRef = useRef(false)
  const previewRef = useRef<VideoPreviewState | null>(null)
  const remuxFailedRef = useRef(false)
  previewRef.current = preview

  const stopSession = useCallback((key: string | null): void => {
    if (!key) return
    void recRequest(`/api/hls/${encodeURIComponent(key)}/stop`, { method: 'POST' }).catch(() => undefined)
  }, [])

  const closePreview = useCallback((): void => {
    seqRef.current += 1
    retryCountRef.current = 0
    legacyLiveRef.current = false
    remuxFailedRef.current = false
    const key = stopKeyRef.current
    stopKeyRef.current = null
    stopSession(key)
    setPreview(null)
    setActiveId(null)
  }, [stopSession])

  // 卸载时停掉临时 HLS 会话，避免推流进程一直在后台跑
  useEffect(() => {
    return () => {
      seqRef.current += 1
      const key = stopKeyRef.current
      stopKeyRef.current = null
      if (key) {
        void recRequest(`/api/hls/${encodeURIComponent(key)}/stop`, { method: 'POST' }).catch(() => undefined)
      }
    }
  }, [])

  const startVod = useCallback(async (video: RecordingVideo, seq: number, notice = ''): Promise<void> => {
    remuxFailedRef.current = false
    setPreview((prev) => prev ? {
      ...prev,
      mediaKey: `vod-${video.id}-${Date.now()}`,
      mode: 'vod',
      url: null,
      isHls: false,
      isFlv: false,
      playlist: null,
      downloadUrl: null,
      loading: true,
      loadingText: '正在准备视频…',
      error: '',
      notice,
      reloadToken: 0,
      stopKey: null,
      remuxFailed: false,
    } : prev)
    // 优先走分段秒开：逐段 Range 直读，不等整场转封装、不额外占 GB 级缓存。
    try {
      const segRes = await recRequest<RecordingSegmentPlaylist>(`/api/videos/${encodeURIComponent(video.id)}/segments`)
      if (seq !== seqRef.current) return
      if (segRes && Array.isArray(segRes.segments) && segRes.segments.length > 0) {
        setPreview((prev) => prev ? {
          ...prev,
          mediaKey: `segments-${video.id}-${segRes.segments.length}`,
          url: null,
          isHls: false,
          isFlv: false,
          playlist: segRes,
          downloadUrl: null,
          loading: false,
          loadingText: '',
          error: '',
        } : prev)
        return
      }
    } catch {
      // 旧后端或分段接口不可用时回退整场转封装
    }
    const started = Date.now()
    for (;;) {
      if (seq !== seqRef.current) return
      try {
        const r = await recRequest<RecordingPlayResult>(`/api/videos/${encodeURIComponent(video.id)}/play`)
        if (seq !== seqRef.current) return
        if (r.ready && r.url) {
          setPreview((prev) => prev ? {
            ...prev,
            mediaKey: `vod-${video.id}-${r.url}`,
            url: resolveMediaUrl(baseUrl, r.url),
            isHls: false,
            isFlv: false,
            playlist: null,
            downloadUrl: resolveMediaUrl(baseUrl, r.url),
            loading: false,
            loadingText: '',
            error: '',
            reloadToken: prev.reloadToken,
          } : prev)
          return
        }
        if (r.job && r.job.status === 'error') {
          remuxFailedRef.current = true
          setPreview((prev) => prev ? {
            ...prev,
            loading: false,
            loadingText: '',
            error: `转封装失败：${r.job?.error || '未知错误'}`,
            remuxFailed: true,
          } : prev)
          return
        }
        const sec = Math.round((Date.now() - started) / 1000)
        const pct = r.job?.progress?.percent
        const eta = r.job?.progress?.etaSec
        const etaText = eta != null ? (eta < 60 ? `，预计还剩 ${eta} 秒` : `，预计还剩约 ${Math.ceil(eta / 60)} 分钟`) : ''
        setPreview((prev) => prev ? {
          ...prev,
          loading: true,
          loadingText: pct != null
            ? `正在转封装 ${Math.floor(pct)}%${etaText}（已等待 ${sec} 秒）`
            : `正在转封装成通用 MP4…（已等待 ${sec} 秒）`,
        } : prev)
      } catch (e) {
        if (seq !== seqRef.current) return
        setPreview((prev) => prev ? {
          ...prev,
          loading: false,
          error: formatApiError(e, '准备播放失败'),
        } : prev)
        return
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1500))
    }
  }, [baseUrl])

  const startFollow = useCallback(async (video: RecordingVideo, seq: number, notice = ''): Promise<boolean> => {
    try {
      const res = await recRequest<{ url: string; key: string }>(`/api/videos/${encodeURIComponent(video.id)}/follow`, { method: 'POST' })
      if (seq !== seqRef.current) {
        stopSession(res.key)
        return false
      }
      stopSession(stopKeyRef.current)
      stopKeyRef.current = res.key
      setPreview((prev) => prev ? {
        ...prev,
        mediaKey: `follow-${video.id}-${Date.now()}`,
        mode: 'follow',
        url: resolveMediaUrl(baseUrl, res.url),
        isHls: true,
        isFlv: false,
        loading: false,
        loadingText: '',
        error: '',
        notice,
        reloadToken: 0,
        stopKey: res.key,
      } : prev)
      return true
    } catch (e) {
      if (seq === seqRef.current) {
        setPreview((prev) => prev ? {
          ...prev,
          loading: false,
          error: formatApiError(e, '跟录失败'),
        } : prev)
      }
      return false
    }
  }, [baseUrl, stopSession])

  const playMode = useCallback(async (video: RecordingVideo, mode: VideoPreviewMode, resetRetries = true): Promise<void> => {
    seqRef.current += 1
    const seq = seqRef.current
    if (resetRetries) {
      retryCountRef.current = 0
      legacyLiveRef.current = false
    }
    remuxFailedRef.current = false
    stopSession(stopKeyRef.current)
    stopKeyRef.current = null
    setActiveId(video.id)
    if (mode === 'vod') {
      if (!previewRef.current || previewRef.current.video.id !== video.id) {
        setPreview({
          mediaKey: `vod-${video.id}`,
          video,
          mode: 'vod',
          url: null,
          isHls: false,
          isFlv: false,
          loading: true,
          loadingText: '正在准备视频…',
          error: '',
          notice: '',
          reloadToken: 0,
          stopKey: null,
          remuxFailed: false,
        })
      }
      await startVod(video, seq)
      return
    }
    if (mode === 'follow') {
      setPreview({
        mediaKey: `follow-${video.id}-${Date.now()}`,
        video,
        mode: 'follow',
        url: null,
        isHls: true,
        isFlv: false,
        loading: true,
        loadingText: '正在准备跟录流…',
        error: '',
        notice: '',
        reloadToken: 0,
        stopKey: null,
        remuxFailed: false,
      })
      await startFollow(video, seq)
      return
    }

    setPreview({
      mediaKey: `live-${video.id}-${Date.now()}`,
      video,
      mode: 'live',
      url: null,
      isHls: false,
      isFlv: false,
      loading: true,
      loadingText: '正在接直播流…',
      error: '',
      notice: '',
      reloadToken: 0,
      stopKey: null,
      remuxFailed: false,
    })
    const room = rooms.find((r) => r.owner === video.owner || r.name === video.owner)
    if (!room || !room.living) {
      if (video.recording) {
        await startFollow(video, seq, room ? '主播已下播，已自动切换为跟录预览' : '找不到直播间，已自动切换为跟录预览')
        return
      }
      if (!room) {
        setPreview((prev) => prev ? { ...prev, loading: false, error: '找不到对应的直播间，请改为「播放已录部分」' } : prev)
        return
      }
    }
    try {
      const roomId = room!.id
      let url: string
      let isHls: boolean
      let isFlv: boolean
      let key: string | null = null
      if (legacyLiveRef.current) {
        // 兜底线路：服务端 ffmpeg 转 HLS
        const res = await recRequest<{ url: string; key: string }>(
          `/api/rooms/${encodeURIComponent(roomId)}/live`,
          { method: 'POST' },
        )
        url = resolveMediaUrl(baseUrl, res.url)
        isHls = true
        isFlv = false
        key = res.key
      } else {
        // 主线路：上游 原始直播链接（FLV 直连 mpegts.js，延迟最低）
        const source = await requestRoomLiveSource(roomId)
        url = source.url
        isFlv = source.protocol === 'flv'
        isHls = !isFlv
      }
      if (seq !== seqRef.current) {
        stopSession(key)
        return
      }
      stopKeyRef.current = key
      setPreview((prev) => prev ? {
        ...prev,
        mediaKey: `live-${video.id}-${key || Date.now()}`,
        mode: 'live',
        url,
        isHls,
        isFlv,
        loading: false,
        loadingText: '',
        error: '',
        reloadToken: 0,
        stopKey: key,
      } : prev)
    } catch (e) {
      if (seq !== seqRef.current) return
      if (video.recording) {
        await startFollow(video, seq, '直播流暂时接不上，已自动切换为跟录预览')
        return
      }
      setPreview((prev) => prev ? { ...prev, loading: false, error: formatApiError(e, '接直播流失败') } : prev)
    }
  }, [rooms, baseUrl, startFollow, startVod, stopSession])

  const openVideo = useCallback((video: RecordingVideo): void => {
    const mode: VideoPreviewMode = video.recording ? 'live' : 'vod'
    void playMode(video, mode, true)
  }, [playMode])

  const handleFatal = useCallback((_kind: PreviewFatalKind): void => {
    const cur = previewRef.current
    if (!cur) return
    if (cur.mode === 'vod') return
    if (cur.mode === 'live') {
      // 直连原始直播流播不出来时，第一次先切服务端 HLS 兜底，再失败才开始计数重试。
      if (!legacyLiveRef.current) {
        legacyLiveRef.current = true
        retryCountRef.current += 1
        void playMode(cur.video, cur.mode, false)
        return
      }
      if (retryCountRef.current < 3) {
        retryCountRef.current += 1
        void playMode(cur.video, cur.mode, false)
        return
      }
    } else if (retryCountRef.current < 3) {
      retryCountRef.current += 1
      void playMode(cur.video, cur.mode, false)
      return
    }
    setPreview((prev) => prev ? {
      ...prev,
      error: cur.mode === 'live'
        ? '直播流反复中断，已停止自动重连；可以切换「跟录」或「已录部分」'
        : '跟录反复中断，已停止自动重连；可以点重试或改看已录部分',
    } : prev)
  }, [playMode])

  const handleRetryPreview = useCallback((): void => {
    const cur = previewRef.current
    if (!cur) return
    if (cur.remuxFailed) {
      setPreview((prev) => prev ? { ...prev, loading: true, loadingText: '正在重新排队转封装…', error: '', remuxFailed: false } : prev)
      void (async () => {
        try {
          await recRequest(`/api/videos/${encodeURIComponent(cur.video.id)}/remux`, { method: 'POST' })
        } catch (e) {
          message.error(formatApiError(e, '重新转封装失败'))
          return
        }
        await playMode(cur.video, 'vod', true)
      })()
      return
    }
    void playMode(cur.video, cur.mode, true)
  }, [playMode])

  return { preview, activeId, playMode, openVideo, closePreview, handleFatal, handleRetryPreview }
}
