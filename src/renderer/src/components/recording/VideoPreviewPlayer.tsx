// VideoPreviewPlayer.tsx - 录播工作区共用的原生页内视频预览（HLS 直播/跟录 + MP4 回放）
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import Hls from 'hls.js'
import { Button, Spin } from 'antd'
import {
  CloseOutlined,
  ExpandAltOutlined,
  ReloadOutlined,
  ShrinkOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'

export type PreviewFatalKind = 'network' | 'media' | 'stall' | 'play'

interface PreviewDockProps {
  mediaKey: string
  title: string
  subtitle?: string
  poster?: string
  url: string | null
  isHls?: boolean
  loading?: boolean
  loadingText?: string
  error?: string
  reloadToken?: number
  headerActions?: ReactNode
  notice?: string
  onRetry?: () => void
  onClose: () => void
  onFatal?: (kind: PreviewFatalKind) => void
}

interface VideoPreviewPlayerProps {
  url: string | null
  isHls?: boolean
  reloadToken?: number
  poster?: string
  onFatal?: (kind: PreviewFatalKind) => void
}

function VideoPreviewPlayer({ url, isHls, reloadToken = 0, poster, onFatal }: VideoPreviewPlayerProps): JSX.Element {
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

    if (isHls && Hls.isSupported()) {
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

      // 转流进程退出后播放列表可能仍在但不再增长，8 秒没有画面推进就交给上层重接。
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
    } else if (isHls && video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url
      requestPlay()
    } else {
      video.src = url
      requestPlay()
    }

    return () => {
      disposed = true
      if (keepAliveTimer) window.clearInterval(keepAliveTimer)
      if (retryTimer) window.clearTimeout(retryTimer)
      video.removeEventListener('timeupdate', onTimeUpdate)
      video.removeEventListener('playing', onTimeUpdate)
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
  }, [url, isHls, reloadToken])

  return (
    <>
      <video
        ref={videoRef}
        className="vm-rec-video"
        controls
        autoPlay
        playsInline
        poster={poster}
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
  mediaKey,
  title,
  subtitle,
  poster,
  url,
  isHls,
  loading,
  loadingText,
  error,
  reloadToken,
  headerActions,
  notice,
  onRetry,
  onClose,
  onFatal,
}: PreviewDockProps): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const dockRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    setExpanded(false)
    // 列表滚到下方后再点卡片时，把滚动容器带回顶部，避免预览在视口外“看起来没反应”
    const scroller = dockRef.current?.closest<HTMLElement>('.vm-rec-content')
    if (scroller && scroller.scrollTop > 0) {
      scroller.scrollTop = 0
    }
  }, [mediaKey])

  return (
    <div ref={dockRef} className={`vm-rec-preview ${expanded ? 'is-expanded' : ''}`} role="region" aria-label="视频预览">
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
          url={url}
          isHls={isHls}
          reloadToken={reloadToken}
          poster={poster}
          onFatal={onFatal}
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
    </div>
  )
}

export default PreviewDock
