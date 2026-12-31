// MonitorWallCell.tsx - 监播墙单格：独立 HLS 会话，开播后拉临时流；换格/停播/清空/卸载时销毁实例并停止推流
import { memo, useEffect, useRef, useState, type CSSProperties } from 'react'
import Hls from 'hls.js'
import { Button, Spin } from 'antd'
import {
  FullscreenOutlined,
  MutedOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SoundOutlined,
} from '@ant-design/icons'
import {
  PLATFORM_NAMES,
  formatApiError,
  recRequest,
  resolveMediaUrl,
  type RecordingRoom,
} from './recordingApi'

interface MonitorWallCellProps {
  slot: number
  roomId: string | null
  room: RecordingRoom | undefined
  baseUrl: string
  /** 跨尺寸格子的网格定位（gridColumn/gridRow 等），由父级按跨度传入。 */
  style?: CSSProperties
}

type CellPhase = 'empty' | 'missing' | 'offline' | 'live'

function MonitorWallCell({ slot, roomId, room, baseUrl, style }: MonitorWallCellProps): JSX.Element {
  const cellRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [retryToken, setRetryToken] = useState(0)
  const [paused, setPaused] = useState(false)
  const [muted, setMuted] = useState(true)
  const [volume, setVolume] = useState(0.8)

  const phase: CellPhase =
    roomId == null ? 'empty' : room ? (room.living ? 'live' : 'offline') : 'missing'
  const living = !!room?.living

  // 音量/静音应用到当前 video 元素
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    video.muted = muted
    video.volume = volume
  }, [muted, volume, phase])

  // 单格 HLS 生命周期：仅在格子处于「直播中」时启动；依赖变化（换房间、停播、重连、卸载）时先销毁旧实例并停旧 key。
  useEffect(() => {
    const video = videoRef.current
    if (phase !== 'live' || !video || !roomId) return

    let disposed = false
    let hls: Hls | null = null
    let startedKey: string | null = null
    const timers: number[] = []
    let stallTimer = 0
    let hadPlayback = false
    let lastAdvance = Date.now()
    let netRetry = 0
    let mediaRecoverAt = 0

    setLoading(true)
    setError('')

    const stopSession = (key: string | null): void => {
      if (!key) return
      void recRequest(`/api/hls/${encodeURIComponent(key)}/stop`, { method: 'POST' }).catch(() => undefined)
    }

    const requestPlay = (): void => {
      const p = video.play()
      if (p && typeof p.catch === 'function') {
        p.catch(() => { /* 自动播放被拦截时由用户手动点播放 */ })
      }
    }

    const boot = async (): Promise<void> => {
      let res: { url: string; key: string }
      try {
        res = await recRequest<{ url: string; key: string }>(
          `/api/rooms/${encodeURIComponent(roomId)}/live`,
          { method: 'POST' },
        )
      } catch (e) {
        if (!disposed) {
          setLoading(false)
          setError(formatApiError(e, '无法获取直播流'))
        }
        return
      }
      if (disposed) {
        stopSession(res.key)
        return
      }
      startedKey = res.key
      const url = resolveMediaUrl(baseUrl, res.url)

      if (Hls.isSupported()) {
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
          setLoading(false)
          requestPlay()
        })
        instance.on(Hls.Events.ERROR, (_event, data) => {
          if (disposed || !data.fatal) return
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            if (netRetry < 3) {
              netRetry += 1
              timers.push(
                window.setTimeout(() => {
                  if (!disposed && hls === instance) instance.startLoad()
                }, 600 * netRetry),
              )
            } else {
              setLoading(false)
              setError('直播流中断，点击重试')
            }
            return
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            const now = Date.now()
            if (now - mediaRecoverAt > 5000) {
              mediaRecoverAt = now
              instance.recoverMediaError()
            } else {
              setLoading(false)
              setError('画面解码异常，点击重试')
            }
            return
          }
          setLoading(false)
          setError(`播放出错：${data.details || '未知错误'}`)
        })
        instance.loadSource(url)
        instance.attachMedia(video)
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = url
        requestPlay()
      } else {
        video.src = url
        requestPlay()
      }
    }
    void boot()

    // 转流进程退出后播放列表可能仍在但不再增长，8 秒没有画面推进就交给上层重接。
    stallTimer = window.setInterval(() => {
      if (disposed) return
      if (!hadPlayback || video.paused || video.ended) {
        lastAdvance = Date.now()
        return
      }
      if (Date.now() - lastAdvance < 8000) return
      lastAdvance = Date.now()
      setLoading(false)
      setError('画面中断，点击重试')
    }, 2000)

    const onTimeUpdate = (): void => {
      lastAdvance = Date.now()
      if (video.currentTime > 0) hadPlayback = true
    }
    const onPlay = (): void => setPaused(false)
    const onPause = (): void => setPaused(true)
    video.addEventListener('timeupdate', onTimeUpdate)
    video.addEventListener('playing', onTimeUpdate)
    video.addEventListener('play', onPlay)
    video.addEventListener('pause', onPause)

    return () => {
      disposed = true
      timers.forEach((t) => window.clearTimeout(t))
      if (stallTimer) window.clearInterval(stallTimer)
      video.removeEventListener('timeupdate', onTimeUpdate)
      video.removeEventListener('playing', onTimeUpdate)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('pause', onPause)
      if (hls) {
        try { hls.destroy() } catch { /* ignore */ }
        hls = null
      }
      stopSession(startedKey)
      try {
        video.pause()
        video.removeAttribute('src')
        video.load()
      } catch { /* ignore */ }
    }
  }, [roomId, living, baseUrl, retryToken, phase])

  const togglePlay = (): void => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) {
      video.play().catch(() => undefined)
      setPaused(false)
    } else {
      video.pause()
      setPaused(true)
    }
  }

  const reconnect = (): void => setRetryToken((t) => t + 1)

  const toggleFullscreen = (): void => {
    const el = cellRef.current
    if (!el) return
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined)
    } else {
      void el.requestFullscreen().catch(() => undefined)
    }
  }

  const platformLabel = room?.platform ? PLATFORM_NAMES[room.platform] || room.platform : ''

  return (
    <div className={`vm-mw-cell ${phase === 'live' ? 'is-live' : ''}`} ref={cellRef} data-slot={slot} style={style}>
      {phase === 'empty' && (
        <div className="vm-mw-cell-empty">
          <span className="vm-mw-cell-empty-hint">空格</span>
        </div>
      )}

      {phase === 'missing' && (
        <div className="vm-mw-cell-notice">
          <div className="vm-mw-cell-notice-sub">房间信息缺失，可能已被移除</div>
        </div>
      )}

      {phase === 'offline' && room && (
        <div className="vm-mw-cell-notice">
          <div className="vm-mw-cell-notice-title" title={room.name}>
            {room.name}
            {room.owner && room.owner !== room.name ? ` · ${room.owner}` : ''}
          </div>
          <div className="vm-mw-cell-notice-sub">直播间未开播，请在房间管理中刷新</div>
          {platformLabel && <span className="vm-mw-cell-tag">{platformLabel}</span>}
        </div>
      )}

      {phase === 'live' && (
        <>
          <video ref={videoRef} className="vm-mw-video" muted autoPlay playsInline />

          {loading && !error && (
            <div className="vm-mw-overlay">
              <Spin size="large" />
              <span>正在加载直播流…</span>
            </div>
          )}

          {error && (
            <div className="vm-mw-overlay is-error">
              <span>{error}</span>
              <Button size="small" icon={<ReloadOutlined />} onClick={reconnect}>重试</Button>
            </div>
          )}

          <div className="vm-mw-cell-label">
            <span title={room?.name}>{room?.name}{room?.owner && room.owner !== room.name ? ` · ${room.owner}` : ''}</span>
            {platformLabel && <span className="vm-mw-cell-tag">{platformLabel}</span>}
          </div>

          <div className="vm-mw-controls">
            <button type="button" className="vm-mw-ctrl" onClick={togglePlay} title={paused ? '播放' : '暂停'}>
              {paused ? <PlayCircleOutlined /> : <PauseCircleOutlined />}
            </button>
            <button type="button" className="vm-mw-ctrl" onClick={reconnect} title="重连">
              <ReloadOutlined />
            </button>
            <button type="button" className="vm-mw-ctrl" onClick={toggleFullscreen} title="全屏">
              <FullscreenOutlined />
            </button>
            <button
              type="button"
              className="vm-mw-ctrl"
              onClick={() => setMuted((m) => !m)}
              title={muted ? '取消静音' : '静音'}
            >
              {muted ? <MutedOutlined /> : <SoundOutlined />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              className="vm-mw-volume"
              onChange={(e) => {
                setVolume(Number(e.target.value))
                setMuted(false)
              }}
              title="音量"
            />
          </div>
        </>
      )}
    </div>
  )
}

export default memo(MonitorWallCell)
