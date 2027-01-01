// VideoPreviewPlayer.tsx - 录播工作区共用的原生页内视频预览（FLV 直连直播 / HLS 直播跟录 + MP4 回放）
import { useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import Hls from 'hls.js'
import { Button, Spin } from 'antd'
import {
  CloseOutlined,
  ExpandAltOutlined,
  ReloadOutlined,
  ShrinkOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import { attachLivePlayer, type LivePlayerHandle } from './livePlayer'
import SegmentedVodPlayer from './SegmentedVodPlayer'
import type { RecordingSegmentPlaylist } from './recordingApi'

/** 用户拖拽分隔条后保存的预览高度比例（相对预览面板） */
const PREVIEW_SPLIT_KEY = 'vm-rec-preview-split'

export type PreviewFatalKind = 'network' | 'media' | 'stall' | 'play'

interface PreviewDockProps {
  baseUrl?: string
  mediaKey: string
  title: string
  subtitle?: string
  poster?: string
  url: string | null
  isHls?: boolean
  /** 原始 FLV 直播流：用 mpegts.js 直连播放（不经服务端 ffmpeg 转封装） */
  isFlv?: boolean
  /** 分段秒开清单：优先逐段 Range 直读，不等整场转封装 */
  playlist?: RecordingSegmentPlaylist | null
  /** 独立播放器窗口模式：隐藏页内「展开/关闭」之外的冗余入口 */
  standalone?: boolean
  loading?: boolean
  loadingText?: string
  error?: string
  reloadToken?: number
  headerActions?: ReactNode
  notice?: string
  onRetry?: () => void
  onClose: () => void
  onFatal?: (kind: PreviewFatalKind) => void
  /** 拿到视频真实分辨率（独立窗口按比例自适应） */
  onVideoSize?: (width: number, height: number) => void
}

interface VideoPreviewPlayerProps {
  baseUrl?: string
  url: string | null
  isHls?: boolean
  isFlv?: boolean
  playlist?: RecordingSegmentPlaylist | null
  standalone?: boolean
  reloadToken?: number
  poster?: string
  onFatal?: (kind: PreviewFatalKind) => void
  onVideoSize?: (width: number, height: number) => void
}

function VideoPreviewPlayer(props: VideoPreviewPlayerProps): JSX.Element {
  const { playlist, baseUrl, poster, standalone, onVideoSize } = props
  if (playlist && playlist.segments.length > 0 && baseUrl) {
    return (
      <SegmentedVodPlayer
        playlist={playlist}
        baseUrl={baseUrl}
        progressKey={playlist.id}
        poster={poster}
        standalone={standalone}
        onVideoSize={onVideoSize}
      />
    )
  }
  return <LegacyVideoPlayer {...props} />
}

function LegacyVideoPlayer({ url, isHls, isFlv, reloadToken = 0, poster, onFatal, onVideoSize }: VideoPreviewPlayerProps): JSX.Element {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const fatalRef = useRef(onFatal)
  fatalRef.current = onFatal
  const [playBlocked, setPlayBlocked] = useState(false)
  const [mediaError, setMediaError] = useState('')

  useEffect(() => {
    const video = videoRef.current
    if (!video || !url) return
    setPlayBlocked(false)
    setMediaError('')

    let disposed = false
    let hls: Hls | null = null
    let liveHandle: LivePlayerHandle | null = null
    let keepAliveTimer = 0
    let lastAdvance = Date.now()
    let hadPlayback = false
    let mediaRecoverAt = 0
    let retryTimer = 0
    let netRetry = 0

    const requestPlay = (): void => {
      const p = video.play()
      if (p && typeof p.catch === 'function') {
        p.catch((err: DOMException | Error) => {
          if (disposed) return
          if (err?.name === 'AbortError') return
          if (err?.name === 'NotAllowedError') setPlayBlocked(true)
          else setMediaError(err?.message || '播放启动失败')
        })
      }
    }

    const onTimeUpdate = (): void => {
      lastAdvance = Date.now()
      if (video.currentTime > 0 && !hadPlayback) hadPlayback = true
    }
    video.addEventListener('timeupdate', onTimeUpdate)
    video.addEventListener('playing', onTimeUpdate)

    if (isFlv) {
      // 原始直播链接直连播放（FLV → mpegts.js），不经过本地 ffmpeg 转 HLS
      liveHandle = attachLivePlayer(video, { url, protocol: 'flv' }, {
        onReady: () => {
          if (disposed) return
          setMediaError('')
          requestPlay()
        },
        onFatal: (kind, message) => {
          if (disposed) return
          setMediaError(message)
          fatalRef.current?.(kind)
        },
      })
    } else if (isHls && Hls.isSupported()) {
      const instance = new Hls({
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
      })
      hls = instance
      instance.on(Hls.Events.MANIFEST_PARSED, () => {
        if (disposed) return
        netRetry = 0
        if (retryTimer) {
          window.clearTimeout(retryTimer)
          retryTimer = 0
        }
        setMediaError('')
        requestPlay()
      })
      instance.on(Hls.Events.ERROR, (_event, data) => {
        if (disposed || !data.fatal) return
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          if (netRetry < 3) {
            netRetry += 1
            setMediaError(`播放流中断，正在重连（${netRetry}/3）…`)
            retryTimer = window.setTimeout(() => {
              retryTimer = 0
              if (!disposed && hls === instance) instance.startLoad()
            }, 600 * netRetry)
          } else {
            setMediaError('播放流中断，已停止自动重试')
            fatalRef.current?.('network')
          }
          return
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          const now = Date.now()
          if (now - mediaRecoverAt > 5000) {
            mediaRecoverAt = now
            setMediaError('画面解码异常，正在恢复…')
            instance.recoverMediaError()
          } else {
            setMediaError('播放出错：解码失败')
            fatalRef.current?.('media')
          }
          return
        }
        setMediaError(`播放出错：${data.details || '未知错误'}`)
        fatalRef.current?.('media')
      })
      instance.loadSource(url)
      instance.attachMedia(video)
    } else if (isHls && video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url
      requestPlay()
    } else {
      video.src = url
      requestPlay()
    }

    if (isFlv || (isHls && Hls.isSupported())) {
      // 直播流断掉后播放列表/连接可能还在但不再出新画面，8 秒没有画面推进就交给上层重接。
      keepAliveTimer = window.setInterval(() => {
        if (disposed) return
        if (!hadPlayback || video.paused || video.ended) {
          lastAdvance = Date.now()
          return
        }
        if (Date.now() - lastAdvance < 8000) return
        lastAdvance = Date.now()
        fatalRef.current?.('stall')
      }, 2000)
    }

    return () => {
      disposed = true
      if (keepAliveTimer) window.clearInterval(keepAliveTimer)
      if (retryTimer) window.clearTimeout(retryTimer)
      video.removeEventListener('timeupdate', onTimeUpdate)
      video.removeEventListener('playing', onTimeUpdate)
      if (liveHandle) {
        liveHandle.destroy()
        liveHandle = null
      }
      if (hls) {
        try { hls.destroy() } catch { /* ignore */ }
        hls = null
      }
      try {
        video.pause()
        video.removeAttribute('src')
        video.load()
      } catch { /* ignore */ }
    }
  }, [url, isHls, isFlv, reloadToken])

  return (
    <>
      <video
        ref={videoRef}
        className="vm-rec-video"
        controls
        autoPlay
        playsInline
        poster={poster}
        onLoadedMetadata={(e) => {
          const video = e.currentTarget
          if (video.videoWidth > 0 && video.videoHeight > 0) onVideoSize?.(video.videoWidth, video.videoHeight)
        }}
        onClick={() => {
          const video = videoRef.current
          if (video && video.paused) video.play().catch(() => setPlayBlocked(true))
        }}
      />
      {playBlocked && (
        <button
          type="button"
          className="vm-rec-video-overlay is-action"
          onClick={() => {
            setPlayBlocked(false)
            videoRef.current?.play().catch(() => setPlayBlocked(true))
          }}
        >
          <VideoCameraOutlined />
          <span>点击开始播放</span>
        </button>
      )}
      {mediaError && !playBlocked && (
        <div className="vm-rec-video-badge">{mediaError}</div>
      )}
    </>
  )
}

function PreviewDock({
  baseUrl,
  mediaKey,
  title,
  subtitle,
  poster,
  url,
  isHls,
  isFlv,
  playlist,
  standalone,
  loading,
  loadingText,
  error,
  reloadToken,
  headerActions,
  notice,
  onRetry,
  onClose,
  onFatal,
  onVideoSize,
}: PreviewDockProps): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  // 用户拖分隔条自定义的预览高度占面板比例（null = 用默认自适应高度）
  const [customRatio, setCustomRatio] = useState<number | null>(() => {
    try {
      const raw = window.localStorage.getItem(PREVIEW_SPLIT_KEY)
      const n = raw ? Number(raw) : NaN
      return Number.isFinite(n) && n >= 0.18 && n <= 0.85 ? n : null
    } catch {
      return null
    }
  })
  const dockRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    setExpanded(false)
    setCollapsed(false)
    // 列表滚到下方后再点卡片时，把滚动容器带回顶部，避免预览在视口外“看起来没反应”
    const scroller = dockRef.current?.closest<HTMLElement>('.vm-rec-content')
    if (scroller && scroller.scrollTop > 0) {
      scroller.scrollTop = 0
    }
  }, [mediaKey])
  // 折叠时暂停画面但保留播放器挂载，展开后能接着看（不重新拉流）
  useEffect(() => {
    if (!collapsed) return
    const video = dockRef.current?.querySelector('video')
    video?.pause()
  }, [collapsed])

  // 分屏拖拽：按住预览底边拖动，实时改高度；松手保存比例，双击恢复默认自适应
  const onResizerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const dock = dockRef.current
    const panel = dock?.parentElement
    if (!dock || !panel) return
    e.preventDefault()
    const panelH = panel.getBoundingClientRect().height
    const startH = dock.getBoundingClientRect().height
    const startY = e.clientY
    let lastH = startH
    const onMove = (ev: PointerEvent): void => {
      lastH = Math.min(panelH - 120, Math.max(120, startH + (ev.clientY - startY)))
      dock.style.height = `${Math.round(lastH)}px`
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      const ratio = Math.min(0.85, Math.max(0.18, lastH / panelH))
      dock.style.height = ''
      setCustomRatio(ratio)
      try { window.localStorage.setItem(PREVIEW_SPLIT_KEY, String(ratio)) } catch { /* ignore */ }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }
  const resetCustomHeight = (): void => {
    setCustomRatio(null)
    try { window.localStorage.removeItem(PREVIEW_SPLIT_KEY) } catch { /* ignore */ }
  }
  const customStyle = !collapsed && !expanded && customRatio != null
    ? { height: `${Math.round(customRatio * 100)}%`, maxHeight: 'calc(100% - 120px)' }
    : undefined

  return (
    <div ref={dockRef} style={customStyle} className={`vm-rec-preview ${expanded ? 'is-expanded' : ''} ${collapsed ? 'is-collapsed' : ''}`} role="region" aria-label="视频预览">
      <div className="vm-rec-preview-head">
        <div className="vm-rec-preview-heading">
          <span className="vm-rec-preview-icon"><VideoCameraOutlined /></span>
          <div className="vm-rec-preview-titles">
            <div className="vm-rec-preview-title" title={title}>{title}</div>
            {subtitle && <div className="vm-rec-preview-sub" title={subtitle}>{subtitle}</div>}
          </div>
        </div>
        <div className="vm-rec-preview-tools">
          {headerActions}
          <Button
            size="small"
            type="text"
            onClick={() => setCollapsed((v) => !v)}
            title={collapsed ? '展开预览画面' : '收起预览画面，把下方列表放大'}
          >
            {collapsed ? '显示画面' : '收起画面'}
          </Button>
          <Button
            size="small"
            type="text"
            icon={expanded ? <ShrinkOutlined /> : <ExpandAltOutlined />}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起' : '展开'}
          </Button>
          <Button size="small" type="text" icon={<CloseOutlined />} onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>
      <div className="vm-rec-preview-body">
        <VideoPreviewPlayer
          baseUrl={baseUrl}
          url={url}
          isHls={isHls}
          isFlv={isFlv}
          playlist={playlist}
          standalone={standalone}
          reloadToken={reloadToken}
          poster={poster}
          onFatal={onFatal}
          onVideoSize={onVideoSize}
        />
        {loading && (
          <div className="vm-rec-video-overlay">
            <Spin size="large" />
            <span>{loadingText || '正在准备视频…'}</span>
          </div>
        )}
        {!loading && error && (
          <div className="vm-rec-video-overlay is-error">
            <span>{error}</span>
            {onRetry && (
              <Button size="small" icon={<ReloadOutlined />} onClick={onRetry}>
                重试
              </Button>
            )}
          </div>
        )}
        {notice && !loading && !error && <div className="vm-rec-preview-notice">{notice}</div>}
      </div>
      {!collapsed && !expanded && (
        <div
          className="vm-rec-preview-resizer"
          role="separator"
          aria-orientation="horizontal"
          aria-label="拖动调整预览高度"
          title="拖动调整预览高度，双击恢复默认"
          onPointerDown={onResizerDown}
          onDoubleClick={resetCustomHeight}
        />
      )}
    </div>
  )
}

export { VideoPreviewPlayer }
export default PreviewDock
