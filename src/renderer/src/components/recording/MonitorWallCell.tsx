// MonitorWallCell.tsx - 监播墙单格：直连原始直播链接（FLV 低延迟播放，失败兜底服务端 HLS）；换格/停播/清空/卸载时销毁会话
import { memo, useEffect, useRef, useState, type CSSProperties } from 'react'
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
  type RecordingRoom,
} from './recordingApi'
import { startRoomLivePlayback } from './livePlayer'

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

  // 单格直播生命周期：直连原始直播链接（FLV 低延迟，失败兜底服务端 HLS）；换房间/停播/重连/卸载时销毁会话。
  useEffect(() => {
    const video = videoRef.current
    if (phase !== 'live' || !video || !roomId) return

    let disposed = false
    let stallTimer = 0
    let hadPlayback = false
    let lastAdvance = Date.now()

    setLoading(true)
    setError('')

    const requestPlay = (): void => {
      const p = video.play()
      if (p && typeof p.catch === 'function') {
        p.catch(() => { /* 自动播放被拦截时由用户手动点播放 */ })
      }
    }

    const session = startRoomLivePlayback({
      video,
      baseUrl,
      roomId,
      onReady: () => {
        if (disposed) return
        setLoading(false)
        requestPlay()
      },
      onFatal: (_kind, message) => {
        if (disposed) return
        setLoading(false)
        setError(message ? `${message}，点击重试` : '直播流中断，点击重试')
      },
    })

    // 直连断流（或兜底转流停更）后画面长时间不推进，8 秒没有 timeupdate 就提示重试。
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
      if (stallTimer) window.clearInterval(stallTimer)
      video.removeEventListener('timeupdate', onTimeUpdate)
      video.removeEventListener('playing', onTimeUpdate)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('pause', onPause)
      session.destroy()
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
