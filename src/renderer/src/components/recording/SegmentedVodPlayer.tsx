// SegmentedVodPlayer.tsx - 分段秒开回放播放器：逐段 Range 直读、章节跳转、倍速、进度记忆、快捷键、截图与画中画
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import mpegts from 'mpegts.js'
import {
  CameraOutlined,
  CaretRightFilled,
  DownloadOutlined,
  ExpandOutlined,
  FastBackwardOutlined,
  FastForwardOutlined,
  PauseOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import {
  buildChapters,
  clearVodProgress,
  formatClock,
  locateTime,
  PLAYBACK_RATES,
  readVodProgress,
  saveVodProgress,
  type SegmentChapter,
} from './segmentPlayer'
import { formatBytes, resolveMediaUrl, type RecordingSegmentPlaylist } from './recordingApi'

interface SegmentedVodPlayerProps {
  playlist: RecordingSegmentPlaylist
  baseUrl: string
  progressKey: string
  poster?: string
  /** 独立播放器窗口里隐藏「独立窗口」按钮 */
  standalone?: boolean
  onOpenStandalone?: () => void
  /** 拿到视频真实分辨率（用于独立窗口按比例自适应） */
  onVideoSize?: (width: number, height: number) => void
}

const KEY_STEP_SEC = 10

export default function SegmentedVodPlayer({
  playlist,
  baseUrl,
  progressKey,
  poster,
  standalone = false,
  onOpenStandalone,
  onVideoSize,
}: SegmentedVodPlayerProps): JSX.Element {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const engineRef = useRef<ReturnType<typeof mpegts.createPlayer> | null>(null)
  const currentIndexRef = useRef(0)
  const loadSeqRef = useRef(0)
  const rateRef = useRef(1)
  const lastSaveRef = useRef(0)
  const pendingSeekRef = useRef<number | null>(null)
  const playOnReadyRef = useRef(true)
  const failStreakRef = useRef(0)
  const loadSegmentRef = useRef<(targetIndex: number, offsetSec?: number, autoPlay?: boolean) => void>(() => undefined)

  const [measured, setMeasured] = useState<Record<number, number>>({})
  const [index, setIndex] = useState(0)
  const [currentSec, setCurrentSec] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [rate, setRate] = useState(1)
  const [muted, setMuted] = useState(false)
  const [volume, setVolume] = useState(1)
  const [buffering, setBuffering] = useState(true)
  const [error, setError] = useState('')

  const chapters = useMemo<SegmentChapter[]>(
    () => {
      const merged = playlist.segments.map((s, i) => ({
        ...s,
        durationSec: measured[i] != null ? measured[i] : s.durationSec,
      }))
      // 复用纯函数时间轴计算
      return buildChapters(merged)
    },
    [playlist.segments, measured],
  )
  const totalSec = chapters.length ? chapters[chapters.length - 1].endSec : 0
  const chaptersRef = useRef(chapters)
  chaptersRef.current = chapters
  const currentSecRef = useRef(0)
  currentSecRef.current = currentSec
  const rateOptions = PLAYBACK_RATES

  const destroyEngine = useCallback((): void => {
    const eng = engineRef.current
    engineRef.current = null
    if (!eng) return
    try { eng.pause() } catch { /* ignore */ }
    try { eng.unload() } catch { /* ignore */ }
    try { eng.detachMediaElement() } catch { /* ignore */ }
    try { eng.destroy() } catch { /* ignore */ }
  }, [])

  const requestPlay = useCallback((): void => {
    const video = videoRef.current
    if (!video) return
    const p = video.play()
    if (p && typeof p.catch === 'function') {
      p.catch(() => setPlaying(false))
    }
  }, [])

  const loadSegment = useCallback((targetIndex: number, offsetSec = 0, autoPlay = true): void => {
    const seg = playlist.segments[targetIndex]
    const video = videoRef.current
    if (!seg || !video) return
    const seq = ++loadSeqRef.current
    destroyEngine()
    currentIndexRef.current = targetIndex
    pendingSeekRef.current = offsetSec > 0 ? offsetSec : null
    playOnReadyRef.current = autoPlay
    setIndex(targetIndex)
    setError('')
    setBuffering(true)
    video.playbackRate = rateRef.current

    const url = resolveMediaUrl(baseUrl, seg.url)
    if (seg.container === 'flv' || seg.container === 'mpegts') {
      if (!mpegts.isSupported()) {
        setError('当前环境不支持该分段格式')
        setBuffering(false)
        return
      }
      try {
        // 不要传 cors:false：mpegts.js 在 cors:false 时会把 fetch 设成 same-origin，
        // 而桌面页面（dev server / file://）与录播服务端口不同源，会被浏览器直接拦成 Exception。
        const player = mpegts.createPlayer(
          { type: seg.container, isLive: false, url },
          { enableWorker: true, enableStashBuffer: true, stashInitialSize: 256, lazyLoad: false },
        )
        engineRef.current = player
        player.on(mpegts.Events.ERROR, (type: string, detail: unknown) => {
          if (loadSeqRef.current !== seq) return
          // 单段解不开/断流时自动跳过到下一段，别让一个碎片段卡住整场回放
          const next = targetIndex + 1
          if (next < playlist.segments.length && failStreakRef.current < 3) {
            failStreakRef.current += 1
            loadSegmentRef.current(next, 0, true)
            return
          }
          setBuffering(false)
          const detailText = detail && typeof detail === 'object'
            ? String((detail as { msg?: string; code?: number }).msg || (detail as { code?: number }).code || '')
            : String(detail || '')
          setError(`分段加载失败：${seg.name}（${type || '未知错误'}${detailText ? `：${detailText}` : ''}）`)
        })
        player.attachMediaElement(video)
        player.load()
      } catch (e) {
        setError(`分段初始化失败：${(e as Error).message}`)
        setBuffering(false)
      }
    } else {
      video.src = url
      video.load()
    }
  }, [baseUrl, destroyEngine, playlist.segments])
  loadSegmentRef.current = loadSegment

  const onLoadedMetadata = useCallback((): void => {
    const video = videoRef.current
    if (!video) return
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      onVideoSize?.(video.videoWidth, video.videoHeight)
    }
    const dur = video.duration
    const idx = currentIndexRef.current
    if (Number.isFinite(dur) && dur > 0) {
      setMeasured((prev) => (prev[idx] === dur ? prev : { ...prev, [idx]: dur }))
    }
    const seek = pendingSeekRef.current
    pendingSeekRef.current = null
    if (seek != null && seek > 0) {
      try { video.currentTime = Math.min(seek, Math.max(0, dur - 0.1)) } catch { /* ignore */ }
    }
    video.playbackRate = rateRef.current
    failStreakRef.current = 0
    setBuffering(false)
    if (playOnReadyRef.current) requestPlay()
    else setPlaying(false)
  }, [onVideoSize, requestPlay])

  // 首次进入：优先从上次进度继续
  useEffect(() => {
    const video = videoRef.current
    const resume = readVodProgress(progressKey)
    const loc = locateTime(chaptersRef.current, resume)
    loadSegment(loc.index, loc.offsetSec, true)
    return () => {
      loadSeqRef.current += 1
      destroyEngine()
      if (video) {
        try { video.pause(); video.removeAttribute('src'); video.load() } catch { /* ignore */ }
      }
    }
  }, [progressKey, loadSegment, destroyEngine])

  const onTimeUpdate = useCallback((): void => {
    const video = videoRef.current
    if (!video) return
    const chs = chaptersRef.current
    const abs = chs[currentIndexRef.current]
      ? chs[currentIndexRef.current].startSec + (video.currentTime || 0)
      : 0
    setCurrentSec(abs)
    const now = Date.now()
    if (now - lastSaveRef.current > 2000) {
      lastSaveRef.current = now
      const lastEnd = chs.length ? chs[chs.length - 1].endSec : 0
      saveVodProgress(progressKey, abs, lastEnd)
    }
  }, [progressKey])

  const onEnded = useCallback((): void => {
    const next = currentIndexRef.current + 1
    if (next < playlist.segments.length) {
      loadSegment(next, 0, true)
      return
    }
    setPlaying(false)
    clearVodProgress(progressKey)
  }, [loadSegment, playlist.segments.length, progressKey])

  const seekTo = useCallback((sec: number): void => {
    const chs = chaptersRef.current
    if (!chs.length) return
    const clamped = Math.max(0, Math.min(totalSec - 0.1, sec))
    const loc = locateTime(chs, clamped)
    if (loc.index !== currentIndexRef.current) {
      loadSegment(loc.index, loc.offsetSec, playing || true)
    } else {
      const video = videoRef.current
      pendingSeekRef.current = null
      try { if (video) video.currentTime = loc.offsetSec } catch { /* ignore */ }
      setCurrentSec(clamped)
    }
  }, [loadSegment, playing, totalSec])

  const togglePlay = useCallback((): void => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) {
      playOnReadyRef.current = true
      video.playbackRate = rateRef.current
      requestPlay()
    } else {
      video.pause()
      setPlaying(false)
    }
  }, [requestPlay])

  const changeRate = useCallback((next: number): void => {
    rateRef.current = next
    setRate(next)
    const video = videoRef.current
    if (video) video.playbackRate = next
  }, [])

  const toggleFullscreen = useCallback((): void => {
    const wrap = wrapRef.current
    if (!wrap) return
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
    else void wrap.requestFullscreen?.().catch(() => undefined)
  }, [])

  const togglePip = useCallback((): void => {
    const video = videoRef.current
    if (!video) return
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => undefined)
    else void video.requestPictureInPicture?.().catch(() => undefined)
  }, [])

  const captureFrame = useCallback((): void => {
    const video = videoRef.current
    const seg = playlist.segments[currentIndexRef.current]
    if (!video || !seg) return
    const t = Math.max(0, Math.round(video.currentTime || 0))
    const a = document.createElement('a')
    a.href = resolveMediaUrl(baseUrl, `/api/videos/${encodeURIComponent(playlist.id)}/frame?file=${seg.index}&t=${t}`)
    a.download = `${seg.name.replace(/\.[^.]+$/, '')}-${t}s.jpg`
    document.body.appendChild(a)
    a.click()
    a.remove()
  }, [baseUrl, playlist.id, playlist.segments])

  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>): void => {
    const tag = (e.target as HTMLElement | null)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA') return
    const key = e.key.toLowerCase()
    if (key === ' ' || key === 'k') {
      e.preventDefault()
      togglePlay()
    } else if (key === 'j' || key === 'arrowleft') {
      e.preventDefault()
      seekTo(currentSec - KEY_STEP_SEC)
    } else if (key === 'l' || key === 'arrowright') {
      e.preventDefault()
      seekTo(currentSec + KEY_STEP_SEC)
    } else if (key === 'f') {
      e.preventDefault()
      toggleFullscreen()
    } else if (key === 'm') {
      e.preventDefault()
      setMuted((v) => {
        const next = !v
        if (videoRef.current) videoRef.current.muted = next
        return next
      })
    } else if (key === ']') {
      const pos = rateOptions.indexOf(rate as typeof rateOptions[number])
      changeRate(rateOptions[Math.min(rateOptions.length - 1, Math.max(0, pos + 1))])
    } else if (key === '[') {
      const pos = rateOptions.indexOf(rate as typeof rateOptions[number])
      changeRate(rateOptions[Math.max(0, pos - 1)] || 1)
    }
  }, [changeRate, currentSec, rate, rateOptions, seekTo, toggleFullscreen, togglePlay])

  // 系统媒体键 + Windows 系统媒体控制（SMTC）：主进程媒体快捷键与耳机/锁屏控制都走这里
  useEffect(() => {
    const onControl = (e: Event): void => {
      const action = (e as CustomEvent<string>).detail
      if (action === 'play-pause') togglePlay()
      else if (action === 'seek-forward') seekTo(currentSecRef.current + KEY_STEP_SEC)
      else if (action === 'seek-backward') seekTo(currentSecRef.current - KEY_STEP_SEC)
      else if (action === 'stop') {
        videoRef.current?.pause()
        setPlaying(false)
      }
    }
    window.addEventListener('vm-rec-player-control', onControl)
    return () => window.removeEventListener('vm-rec-player-control', onControl)
  }, [seekTo, togglePlay])

  useEffect(() => {
    const ms = navigator.mediaSession
    if (!ms || typeof MediaMetadata === 'undefined') return
    try {
      ms.metadata = new MediaMetadata({ title: playlist.id, artist: '录播回放', album: '视频合并 App' })
      ms.setActionHandler('play', () => {
        playOnReadyRef.current = true
        requestPlay()
      })
      ms.setActionHandler('pause', () => {
        videoRef.current?.pause()
        setPlaying(false)
      })
      ms.setActionHandler('seekbackward', () => seekTo(currentSecRef.current - KEY_STEP_SEC))
      ms.setActionHandler('seekforward', () => seekTo(currentSecRef.current + KEY_STEP_SEC))
      ms.setActionHandler('seekto', (details) => {
        if (typeof details.seekTime === 'number') seekTo(details.seekTime)
      })
      const syncPosition = (): void => {
        const dur = chaptersRef.current.length ? chaptersRef.current[chaptersRef.current.length - 1].endSec : 0
        if (dur > 0 && 'setPositionState' in ms) {
          try { ms.setPositionState({ duration: dur, playbackRate: rateRef.current, position: Math.min(currentSecRef.current, dur) }) } catch { /* ignore */ }
        }
      }
      syncPosition()
      const timer = window.setInterval(() => {
        if (playing) {
          try { ms.playbackState = 'playing' } catch { /* ignore */ }
          syncPosition()
        }
      }, 1000)
      return () => {
        window.clearInterval(timer)
        try { ms.playbackState = 'none' } catch { /* ignore */ }
      }
    } catch {
      return
    }
  }, [playlist.id, seekTo, togglePlay, playing, requestPlay])

  const currentSeg = playlist.segments[index]
  const progressPct = totalSec > 0 ? Math.min(100, (currentSec / totalSec) * 100) : 0

  return (
    <div
      ref={wrapRef}
      className="vm-seg-player"
      tabIndex={0}
      onKeyDown={onKeyDown}
      aria-label="分段录像播放器"
    >
      <div className="vm-seg-player-stage">
        <video
          ref={videoRef}
          className="vm-rec-video"
          poster={poster}
          playsInline
          autoPlay
          onLoadedMetadata={onLoadedMetadata}
          onTimeUpdate={onTimeUpdate}
          onPlaying={() => { setPlaying(true); setBuffering(false) }}
          onPause={() => setPlaying(false)}
          onWaiting={() => setBuffering(true)}
          onEnded={onEnded}
          onError={() => {
            const next = currentIndexRef.current + 1
            if (next < playlist.segments.length && failStreakRef.current < 3) {
              failStreakRef.current += 1
              loadSegmentRef.current(next, 0, true)
              return
            }
            setBuffering(false)
            setError('当前分段播放失败，可尝试切换分段或重试')
          }}
          onClick={togglePlay}
        />
        {buffering && !error && <div className="vm-seg-player-loading">正在加载第 {index + 1} / {playlist.segments.length} 段…</div>}
        {error && <div className="vm-seg-player-error">{error}</div>}
        <div className="vm-seg-player-corner">
          {currentSeg ? `${formatBytes(currentSeg.size)} · ${currentSeg.name}` : ''}
        </div>
      </div>

      <div className="vm-seg-controls">
        <div className="vm-seg-timeline-row">
          <span className="vm-seg-time">{formatClock(currentSec)} / {formatClock(totalSec)}</span>
          <div
            className="vm-seg-track"
            role="slider"
            tabIndex={0}
            aria-label="播放进度"
            aria-valuemin={0}
            aria-valuemax={Math.round(totalSec)}
            aria-valuenow={Math.round(currentSec)}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              const pct = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0
              seekTo(pct * totalSec)
            }}
          >
            <div className="vm-seg-track-fill" style={{ width: `${progressPct}%` }} />
            {chapters.map((ch) => (
              <button
                key={ch.index}
                type="button"
                className={`vm-seg-chapter ${ch.index === index ? 'is-active' : ''}`}
                style={{ left: `${totalSec > 0 ? (ch.startSec / totalSec) * 100 : 0}%` }}
                title={`第 ${ch.index + 1} 段 · ${ch.name}（${formatClock(ch.startSec)}）`}
                onClick={(e) => { e.stopPropagation(); seekTo(ch.startSec) }}
              />
            ))}
          </div>
          <span className="vm-seg-count">第 {index + 1}/{playlist.segments.length} 段</span>
        </div>

        <div className="vm-seg-btn-row">
          <button type="button" className="vm-seg-btn is-main" onClick={togglePlay} title="播放 / 暂停（空格）">
            {playing ? <PauseOutlined /> : <CaretRightFilled />}
          </button>
          <button type="button" className="vm-seg-btn" onClick={() => seekTo(currentSec - KEY_STEP_SEC)} title="后退 10 秒（J）">
            <FastBackwardOutlined />
          </button>
          <button type="button" className="vm-seg-btn" onClick={() => seekTo(currentSec + KEY_STEP_SEC)} title="前进 10 秒（L）">
            <FastForwardOutlined />
          </button>
          <button type="button" className="vm-seg-btn is-rate" onClick={() => {
            const pos = rateOptions.indexOf(rate as typeof rateOptions[number])
            changeRate(rateOptions[(pos + 1) % rateOptions.length])
          }} title="切换倍速（[ / ]）">{rate}x</button>
          <button type="button" className="vm-seg-btn" onClick={() => {
            setMuted((v) => {
              const next = !v
              if (videoRef.current) videoRef.current.muted = next
              return next
            })
          }} title="静音（M）">{muted ? '静音' : '有声'}</button>
          <input
            className="vm-seg-volume"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            aria-label="音量"
            onChange={(e) => {
              const v = Number(e.target.value)
              setVolume(v)
              setMuted(v === 0)
              if (videoRef.current) {
                videoRef.current.volume = v
                videoRef.current.muted = v === 0
              }
            }}
          />
          <span className="vm-seg-spacer" />
          <button type="button" className="vm-seg-btn" onClick={captureFrame} title="截取当前画面">
            <CameraOutlined /> 截图
          </button>
          {!standalone && onOpenStandalone && (
            <button type="button" className="vm-seg-btn" onClick={onOpenStandalone} title="在独立窗口播放（可置顶/拖到副屏）">
              <ExpandOutlined /> 独立窗口
            </button>
          )}
          <button type="button" className="vm-seg-btn" onClick={togglePip} title="画中画">
            画中画
          </button>
          <button type="button" className="vm-seg-btn" onClick={toggleFullscreen} title="全屏（F）">
            <ExpandOutlined />
          </button>
          <button type="button" className="vm-seg-btn" onClick={() => { clearVodProgress(progressKey); seekTo(0) }} title="从头播放">
            <ReloadOutlined />
          </button>
          <a
            className="vm-seg-btn"
            href={resolveMediaUrl(baseUrl, `/media/raw/${encodeURIComponent(playlist.id)}?file=${index}&download=1`)}
            download
            title="下载当前分段原片"
          >
            <DownloadOutlined />
          </a>
        </div>
      </div>
    </div>
  )
}
