// useRoomPreview.ts - 直播间页内预览：直播流（直连原始直播链接）/ 跟录切换、断流自动重试与临时 HLS 会话清理
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PreviewFatalKind } from './VideoPreviewPlayer'
import {
  formatApiError,
  recRequest,
  resolveMediaUrl,
  type RecordingRoom,
  type RecordingVideoList,
} from './recordingApi'
import { requestRoomLiveSource } from './liveStream'

export type RoomPreviewMode = 'live' | 'follow'

export interface RoomPreviewState {
  mediaKey: string
  roomId: string
  mode: RoomPreviewMode
  title: string
  subtitle: string
  url: string | null
  /** 直播模式：true 表示 FLV 原始直播流（mpegts.js 直连播放） */
  isFlv?: boolean
  loading: boolean
  error: string
  reloadToken: number
  notice?: string
}

interface UseRoomPreviewOptions {
  baseUrl: string
  rooms: RecordingRoom[]
}

export interface RoomPreviewController {
  preview: RoomPreviewState | null
  closePreview: () => void
  startLivePreview: (room: RecordingRoom, resetRetries?: boolean) => Promise<void>
  startFollowManual: (room: RecordingRoom) => Promise<void>
  handlePreviewFatal: (kind: PreviewFatalKind) => void
  handleRetryPreview: () => void
}

export function useRoomPreview({ baseUrl, rooms }: UseRoomPreviewOptions): RoomPreviewController {
  const [preview, setPreview] = useState<RoomPreviewState | null>(null)

  const seqRef = useRef(0)
  const stopKeyRef = useRef<string | null>(null)
  const retryCountRef = useRef(0)
  // 直连原始直播流失败后，本轮预览改用服务端 ffmpeg 转 HLS 兜底（手动重新看直播会复位）
  const legacyHlsRef = useRef(false)
  const previewRef = useRef<RoomPreviewState | null>(null)
  previewRef.current = preview

  const stopSession = useCallback((key: string | null): void => {
    if (!key) return
    void recRequest(`/api/hls/${encodeURIComponent(key)}/stop`, { method: 'POST' }).catch(() => undefined)
  }, [])

  const closePreview = useCallback((): void => {
    seqRef.current += 1
    retryCountRef.current = 0
    legacyHlsRef.current = false
    const key = stopKeyRef.current
    stopKeyRef.current = null
    stopSession(key)
    setPreview(null)
  }, [stopSession])

  // 卸载或切换标签页时停掉临时 HLS 会话，避免推流进程一直在后台跑。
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

  const startFollowPreview = useCallback(async (room: RecordingRoom, seq: number, auto: boolean): Promise<boolean> => {
    const owner = room.owner || room.name
    try {
      const list = await recRequest<RecordingVideoList>(`/api/videos?owner=${encodeURIComponent(owner)}&recording=1&limit=1`)
      const video = list.list?.[0]
      if (!video) throw new Error('当前没有可跟录的录制文件')
      if (seq !== seqRef.current) return false
      const res = await recRequest<{ url: string; key: string }>(`/api/videos/${encodeURIComponent(video.id)}/follow`, { method: 'POST' })
      if (seq !== seqRef.current) {
        stopSession(res.key)
        return false
      }
      stopSession(stopKeyRef.current)
      stopKeyRef.current = res.key
      setPreview({
        mediaKey: `follow-${video.id}-${Date.now()}`,
        roomId: room.id,
        mode: 'follow',
        title: `${room.name} · 跟录预览`,
        subtitle: `${video.title || '录制中'} · 从文件开头按实时速度跟随`,
        url: resolveMediaUrl(baseUrl, res.url),
        loading: false,
        error: '',
        reloadToken: 0,
        notice: auto ? '直播流暂时接不上，已自动切换为跟录预览' : undefined,
      })
      return true
    } catch (e) {
      if (seq === seqRef.current) {
        setPreview((prev) => prev ? {
          ...prev,
          loading: false,
          error: formatApiError(e, '跟录预览失败'),
        } : prev)
      }
      return false
    }
  }, [baseUrl, stopSession])

  const startLivePreview = useCallback(async (room: RecordingRoom, resetRetries = true): Promise<void> => {
    seqRef.current += 1
    const seq = seqRef.current
    if (resetRetries) {
      retryCountRef.current = 0
      legacyHlsRef.current = false
    }
    stopSession(stopKeyRef.current)
    stopKeyRef.current = null
    setPreview({
      mediaKey: `live-${room.id}-${Date.now()}`,
      roomId: room.id,
      mode: 'live',
      title: `${room.name} · 直播预览`,
      subtitle: room.title || (room.living ? '正在直播' : '正在接直播流'),
      url: null,
      isFlv: false,
      loading: true,
      error: '',
      reloadToken: 0,
    })
    try {
      let url: string
      let isFlv: boolean
      let key: string | null = null
      if (legacyHlsRef.current) {
        // 兜底线路：服务端 ffmpeg 转 HLS
        const res = await recRequest<{ url: string; key: string }>(
          `/api/rooms/${encodeURIComponent(room.id)}/live`,
          { method: 'POST' },
        )
        url = resolveMediaUrl(baseUrl, res.url)
        isFlv = false
        key = res.key
      } else {
        // 主线路：biliLive-tools 原始直播链接（FLV 直连 mpegts.js，延迟最低）
        const source = await requestRoomLiveSource(room.id)
        url = source.url
        isFlv = source.protocol === 'flv'
      }
      if (seq !== seqRef.current) {
        stopSession(key)
        return
      }
      stopKeyRef.current = key
      setPreview({
        mediaKey: `live-${room.id}-${key || Date.now()}`,
        roomId: room.id,
        mode: 'live',
        title: `${room.name} · 直播预览`,
        subtitle: room.title || '实时直播流',
        url,
        isFlv,
        loading: false,
        error: '',
        reloadToken: 0,
      })
    } catch (e) {
      if (seq !== seqRef.current) return
      // 主播可能刚下播但录制仍在收尾：自动退到跟录，不让预览停在黑屏报错。
      if (room.recording && (await startFollowPreview(room, seq, true))) return
      if (seq !== seqRef.current) return
      setPreview((prev) => prev ? {
        ...prev,
        isFlv: false,
        loading: false,
        error: formatApiError(e, '接直播流失败（可能已下播）'),
        reloadToken: prev.reloadToken + 1,
      } : prev)
    }
  }, [baseUrl, startFollowPreview, stopSession])

  const startFollowManual = useCallback(async (room: RecordingRoom): Promise<void> => {
    seqRef.current += 1
    const seq = seqRef.current
    retryCountRef.current = 0
    stopSession(stopKeyRef.current)
    stopKeyRef.current = null
    setPreview({
      mediaKey: `follow-${room.id}-${Date.now()}`,
      roomId: room.id,
      mode: 'follow',
      title: `${room.name} · 跟录预览`,
      subtitle: '正在打开录制文件…',
      url: null,
      loading: true,
      error: '',
      reloadToken: 0,
    })
    await startFollowPreview(room, seq, false)
  }, [startFollowPreview, stopSession])

  const handlePreviewFatal = useCallback((kind: PreviewFatalKind): void => {
    const cur = previewRef.current
    if (!cur) return
    const room = rooms.find((r) => r.id === cur.roomId)
    if (!room) {
      setPreview((prev) => prev ? { ...prev, error: '房间已不在列表中' } : prev)
      return
    }
    if (cur.mode === 'live') {
      // 直连原始直播流播不出来时，第一次先切服务端 HLS 兜底，再失败才开始计数重试。
      if (!legacyHlsRef.current) {
        legacyHlsRef.current = true
        retryCountRef.current += 1
        void startLivePreview(room, false)
        return
      }
      if (retryCountRef.current < 3) {
        retryCountRef.current += 1
        void startLivePreview(room, false)
        return
      }
    } else if (retryCountRef.current < 3) {
      retryCountRef.current += 1
      void startFollowManual(room)
      return
    }
    setPreview((prev) => prev ? {
      ...prev,
      error: cur.mode === 'live'
        ? `直播流中断（${kind === 'stall' ? '画面长时间不更新' : '网络或解码异常'}），已停止自动重连`
        : '跟录中断，已停止自动重连',
    } : prev)
  }, [rooms, startFollowManual, startLivePreview])

  const handleRetryPreview = useCallback((): void => {
    const cur = previewRef.current
    if (!cur) return
    const room = rooms.find((r) => r.id === cur.roomId)
    if (!room) return
    if (cur.mode === 'live') void startLivePreview(room, true)
    else void startFollowManual(room)
  }, [rooms, startFollowManual, startLivePreview])

  return { preview, closePreview, startLivePreview, startFollowManual, handlePreviewFatal, handleRetryPreview }
}
