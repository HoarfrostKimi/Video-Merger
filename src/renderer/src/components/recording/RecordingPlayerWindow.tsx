// RecordingPlayerWindow.tsx - 录像独立播放器窗口：可置顶（F9）、全屏（F11）、拖到副屏，并与系统媒体键联动
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Spin } from 'antd'
import { CloseOutlined, PushpinOutlined, VideoCameraOutlined } from '@ant-design/icons'
import SegmentedVodPlayer from './SegmentedVodPlayer'
import { VideoPreviewPlayer } from './VideoPreviewPlayer'
import {
  formatApiError,
  recRequest,
  resolveMediaUrl,
  type RecordingPlayResult,
  type RecordingSegmentPlaylist,
} from './recordingApi'
import '../../assets/styles/player-window.css'

interface PlayerPayload {
  videoId: string
  baseUrl: string
  title?: string
  poster?: string
}

function RecordingPlayerWindow(): JSX.Element {
  const [payload, setPayload] = useState<PlayerPayload | null>(null)
  const [playlist, setPlaylist] = useState<RecordingSegmentPlaylist | null>(null)
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [pinned, setPinned] = useState(false)

  useEffect(() => {
    let alive = true
    const apply = (next: PlayerPayload | null): void => {
      if (!alive || !next || !next.videoId || !next.baseUrl) return
      setPayload(next)
    }
    void window.api?.getRecordingPlayerPayload?.().then(apply).catch(() => undefined)
    const off = window.api?.onRecordingPlayerLoad?.(apply)
    const offControl = window.api?.onRecordingPlayerControl?.((action) => {
      window.dispatchEvent(new CustomEvent('vm-rec-player-control', { detail: action }))
    })
    return () => {
      alive = false
      if (typeof off === 'function') off()
      if (typeof offControl === 'function') offControl()
    }
  }, [])

  useEffect(() => {
    if (!payload) return
    let alive = true
    setLoading(true)
    setError('')
    setPlaylist(null)
    setFallbackUrl(null)
    void (async () => {
      try {
        const seg = await recRequest<RecordingSegmentPlaylist>(`/api/videos/${encodeURIComponent(payload.videoId)}/segments`)
        if (!alive) return
        if (Array.isArray(seg?.segments) && seg.segments.length > 0) {
          setPlaylist(seg)
          setLoading(false)
          return
        }
        const play = await recRequest<RecordingPlayResult>(`/api/videos/${encodeURIComponent(payload.videoId)}/play`)
        if (!alive) return
        if (play.url) setFallbackUrl(resolveMediaUrl(payload.baseUrl, play.url))
        else setError('这个场次暂时无法播放')
      } catch (e) {
        if (alive) setError(formatApiError(e, '读取录像失败'))
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => { alive = false }
  }, [payload])

  // 按视频真实宽高比自动贴合窗口：
  // 视频区以外的固定占用（顶栏 + 控制条 + 内边距）用当前窗口高度减舞台高度实测，再按屏幕可用区域上限求内容尺寸。
  const lastSizeKeyRef = useRef('')
  const handleVideoSize = useCallback((width: number, height: number): void => {
    if (!width || !height) return
    const key = `${width}x${height}`
    if (lastSizeKeyRef.current === key) return
    lastSizeKeyRef.current = key
    const stage = document.querySelector('.vm-seg-player-stage') as HTMLElement | null
    const chromeH = Math.max(96, window.innerHeight - (stage ? stage.clientHeight : window.innerHeight - 150))
    const availW = window.screen.availWidth || 1280
    const availH = window.screen.availHeight || 800
    const maxVideoW = Math.max(280, Math.min(1280, availW * 0.92) - 20)
    const maxVideoH = Math.max(200, availH * 0.88 - chromeH)
    const ratio = width / height
    let videoW = maxVideoW
    let videoH = videoW / ratio
    if (videoH > maxVideoH) {
      videoH = maxVideoH
      videoW = videoH * ratio
    }
    const resize = window.api?.resizeRecordingPlayer
    if (!resize) return
    void resize({
      width: Math.round(videoW + 20),
      height: Math.round(videoH + chromeH),
    }).catch(() => undefined)
  }, [])

  const togglePin = useCallback(async (): Promise<void> => {
    try {
      const res = await window.api?.togglePlayerAlwaysOnTop?.()
      if (res && typeof res.alwaysOnTop === 'boolean') setPinned(res.alwaysOnTop)
    } catch { /* 置顶失败不影响播放 */ }
  }, [])

  return (
    <div className="vm-player-window">
      <header className="vm-player-window-head">
        <span className="vm-player-window-icon"><VideoCameraOutlined /></span>
        <div className="vm-player-window-title" title={payload?.title || ''}>
          {payload?.title || '录像独立播放器'}
        </div>
        <div className="vm-player-window-actions">
          <Button
            size="small"
            type={pinned ? 'primary' : 'text'}
            icon={<PushpinOutlined />}
            onClick={() => { void togglePin() }}
            title="窗口置顶（F9）"
          >
            {pinned ? '已置顶' : '置顶'}
          </Button>
          <Button size="small" type="text" icon={<CloseOutlined />} onClick={() => window.close()} title="关闭窗口">
            关闭
          </Button>
        </div>
      </header>
      <div className="vm-player-window-body">
        {loading && <div className="vm-player-window-state"><Spin /><span>正在加载录像…</span></div>}
        {!loading && error && <div className="vm-player-window-state is-error">{error}</div>}
        {!loading && !error && payload && playlist && (
          <SegmentedVodPlayer
            playlist={playlist}
            baseUrl={payload.baseUrl}
            progressKey={payload.videoId}
            poster={payload.poster}
            standalone
            onVideoSize={handleVideoSize}
          />
        )}
        {!loading && !error && payload && fallbackUrl && !playlist && (
          <VideoPreviewPlayer
            baseUrl={payload.baseUrl}
            url={fallbackUrl}
            poster={payload.poster}
            standalone
            onVideoSize={handleVideoSize}
          />
        )}
      </div>
    </div>
  )
}

export default RecordingPlayerWindow
