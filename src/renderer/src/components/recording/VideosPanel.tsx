// VideosPanel.tsx - 原生录像回放：左侧主播分类目录 + 右侧按主播分组的片段区，页内预览、转码进度、分页加载更多
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Input, Spin, message } from 'antd'
import {
  CloudDownloadOutlined,
  FileTextOutlined,
  PlayCircleFilled,
  ReloadOutlined,
  SearchOutlined,
  TeamOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import PreviewDock, { type PreviewFatalKind } from './VideoPreviewPlayer'
import {
  formatApiError,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRelative,
  PLATFORM_NAMES,
  recRequest,
  resolveMediaUrl,
  type RecordingOwnerSummary,
  type RecordingPlayResult,
  type RecordingRoom,
  type RecordingVideo,
  type RecordingVideoList,
} from './recordingApi'
import '../../assets/styles/recording-videos.css'

interface VideosPanelProps {
  baseUrl: string
  rooms: RecordingRoom[]
  ownerPreset: { owner: string; nonce: number } | null
}

type VideoKindFilter = 'all' | 'record' | 'merged' | 'recording'

interface VideoPreviewState {
  mediaKey: string
  video: RecordingVideo
  mode: 'live' | 'follow' | 'vod'
  url: string | null
  isHls: boolean
  loading: boolean
  loadingText: string
  error: string
  notice: string
  reloadToken: number
  stopKey: string | null
  remuxFailed: boolean
}

interface OwnerGroup {
  owner: string
  list: RecordingVideo[]
  summary?: RecordingOwnerSummary
}

function platformLabel(platform?: string): string {
  if (!platform) return '未知平台'
  return PLATFORM_NAMES[platform] || platform
}

function VideosPanel({ baseUrl, rooms, ownerPreset }: VideosPanelProps): JSX.Element {
  const [videos, setVideos] = useState<RecordingVideo[]>([])
  const [owners, setOwners] = useState<RecordingOwnerSummary[]>([])
  const [total, setTotal] = useState(0)
  const [totalSize, setTotalSize] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [q, setQ] = useState('')
  const [owner, setOwner] = useState('')
  const [kind, setKind] = useState<VideoKindFilter>('all')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [preview, setPreview] = useState<VideoPreviewState | null>(null)

  const seqRef = useRef(0)
  const stopKeyRef = useRef<string | null>(null)
  const retryCountRef = useRef(0)
  const previewRef = useRef<VideoPreviewState | null>(null)
  const remuxFailedRef = useRef(false)
  const hasLoadedRef = useRef(false)
  previewRef.current = preview

  const buildQuery = useCallback((offset: number, limit: number, query: string, ownerFilter: string, kindFilter: VideoKindFilter): string => {
    const params = new URLSearchParams()
    if (ownerFilter) params.set('owner', ownerFilter)
    if (query.trim()) params.set('q', query.trim())
    if (kindFilter === 'record' || kindFilter === 'merged') params.set('kind', kindFilter)
    if (kindFilter === 'recording') params.set('recording', '1')
    params.set('limit', String(limit))
    params.set('offset', String(offset))
    return `/api/videos?${params.toString()}`
  }, [])

  const load = useCallback(async (options: { offset?: number; append?: boolean; silent?: boolean } = {}): Promise<void> => {
    const offset = options.offset ?? 0
    const limit = 60
    if (options.append) setLoadingMore(true)
    else if (!options.silent) setLoading(true)
    if (!options.silent) setError('')
    try {
      const data = await recRequest<RecordingVideoList>(buildQuery(offset, limit, q, owner, kind))
      if (!hasLoadedRef.current) hasLoadedRef.current = true
      setVideos((prev) => (options.append ? [...prev, ...(data.list || [])] : (data.list || [])))
      setOwners(data.owners || [])
      setTotal(data.total || 0)
      const st = data.stats as { totalSize?: number } | undefined
      if (st && typeof st.totalSize === 'number') setTotalSize(st.totalSize)
      setError('')
    } catch (e) {
      if (!options.silent) setError(formatApiError(e, '读取录像库失败'))
    } finally {
      setLoading(false)
      setLoadingMore(false)
    }
  }, [buildQuery, q, owner, kind])

  // 筛选条件变化时重新查询第一页；输入框做 300ms 防抖，避免每敲一个字就打接口。
  useEffect(() => {
    const timer = window.setTimeout(() => { void load({ offset: 0 }) }, 260)
    return () => window.clearTimeout(timer)
  }, [load])

  useEffect(() => {
    if (!ownerPreset) return
    setKind('all')
    setQ('')
    setOwner(ownerPreset.owner)
  }, [ownerPreset])

  // 每隔几秒静默刷新第一页，录制中的场次时长/状态能自己更新；不打断当前播放。
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      void load({ offset: 0, silent: true })
    }, 8000)
    return () => window.clearInterval(timer)
  }, [load])

  const stopSession = useCallback((key: string | null): void => {
    if (!key) return
    void recRequest(`/api/hls/${encodeURIComponent(key)}/stop`, { method: 'POST' }).catch(() => undefined)
  }, [])

  const closePreview = useCallback((): void => {
    seqRef.current += 1
    retryCountRef.current = 0
    remuxFailedRef.current = false
    const key = stopKeyRef.current
    stopKeyRef.current = null
    stopSession(key)
    setPreview(null)
    setActiveId(null)
  }, [stopSession])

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
      loading: true,
      loadingText: '正在准备视频…',
      error: '',
      notice,
      reloadToken: 0,
      stopKey: null,
      remuxFailed: false,
    } : prev)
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

  const playMode = useCallback(async (video: RecordingVideo, mode: 'live' | 'follow' | 'vod', resetRetries = true): Promise<void> => {
    seqRef.current += 1
    const seq = seqRef.current
    if (resetRetries) retryCountRef.current = 0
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
      isHls: true,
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
      const res = await recRequest<{ url: string; key: string }>(`/api/rooms/${encodeURIComponent(roomId)}/live`, { method: 'POST' })
      if (seq !== seqRef.current) {
        stopSession(res.key)
        return
      }
      stopKeyRef.current = res.key
      setPreview((prev) => prev ? {
        ...prev,
        mediaKey: `live-${video.id}-${res.key}`,
        mode: 'live',
        url: resolveMediaUrl(baseUrl, res.url),
        isHls: true,
        loading: false,
        loadingText: '',
        error: '',
        reloadToken: 0,
        stopKey: res.key,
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
    const mode: 'live' | 'follow' | 'vod' = video.recording ? 'live' : 'vod'
    void playMode(video, mode, true)
  }, [playMode])

  const handleFatal = useCallback((_kind: PreviewFatalKind): void => {
    const cur = previewRef.current
    if (!cur) return
    if (cur.mode === 'vod') return
    if (retryCountRef.current < 3) {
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

  const kindChips = useMemo<Array<[VideoKindFilter, string]>>(() => [
    ['all', '全部'],
    ['recording', '正在录制'],
    ['record', '录制场次'],
    ['merged', '合并成品'],
  ], [])

  // 主播目录：以后端 owners 摘要（全库口径）为主；当前已加载片段里出现、但摘要未覆盖的 owner（如「合并成品」）
  // 才按已加载片段推导场次/大小/最近时间，避免把后端全库统计重复累加。
  const ownerDir = useMemo<RecordingOwnerSummary[]>(() => {
    const byKey = new Map<string, { summary: RecordingOwnerSummary; fromList: boolean }>()
    for (const o of owners) {
      if (!o || !o.owner) continue
      byKey.set(o.owner, { summary: { ...o }, fromList: false })
    }
    for (const v of videos) {
      if (!v.owner) continue
      if (!byKey.has(v.owner)) {
        byKey.set(v.owner, {
          summary: { owner: v.owner, platform: v.platform, sessions: 0, size: 0, recording: false, latest: null },
          fromList: true,
        })
      }
    }
    for (const v of videos) {
      const cur = byKey.get(v.owner)
      if (!cur || !cur.fromList) continue
      cur.summary.sessions = (cur.summary.sessions ?? 0) + 1
      cur.summary.size = (cur.summary.size ?? 0) + (v.totalSize || 0)
      cur.summary.recording = cur.summary.recording || !!v.recording
      const st = v.startMs
      if (st) cur.summary.latest = Math.max(cur.summary.latest ?? 0, st)
    }
    return Array.from(byKey.values())
      .map((x) => x.summary)
      .sort((a, b) => (b.latest ?? 0) - (a.latest ?? 0))
  }, [owners, videos])

  // 「全部主播」视图下按已加载片段在客户端分组；后端分页按场次进行，分组内只包含已加载的片段。
  const groups = useMemo<OwnerGroup[]>(() => {
    if (owner) return []
    const map = new Map<string, RecordingVideo[]>()
    for (const v of videos) {
      const key = v.owner || '未分类'
      const list = map.get(key)
      if (list) list.push(v)
      else map.set(key, [v])
    }
    return Array.from(map.entries())
      .map(([ownerName, list]) => ({
        owner: ownerName,
        list,
        summary: ownerDir.find((o) => o.owner === ownerName),
      }))
      .sort((a, b) => (b.summary?.latest ?? 0) - (a.summary?.latest ?? 0))
  }, [videos, owner, ownerDir])

  const selectedSummary = owner ? ownerDir.find((o) => o.owner === owner) : undefined

  const avatarUrlFor = (ownerName: string): string | undefined => {
    const room = rooms.find((r) => r.owner === ownerName || r.name === ownerName)
    return room?.avatar || undefined
  }

  const previewVideo = preview?.video || null
  const thumbFor = (id: string): string => resolveMediaUrl(baseUrl, `/api/videos/${encodeURIComponent(id)}/thumb`)

  const renderCard = (video: RecordingVideo): JSX.Element => {
    const active = activeId === video.id
    return (
      <button
        key={video.id}
        type="button"
        className={`vm-rec-video-card ${active ? 'is-active' : ''} ${video.recording ? 'is-recording' : ''}`}
        onClick={() => openVideo(video)}
      >
        <div className="vm-rec-video-thumb">
          <img
            src={thumbFor(video.id)}
            alt=""
            loading="lazy"
            onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden' }}
          />
          <span className="vm-rec-video-thumb-shade" />
          <span className="vm-rec-video-play"><PlayCircleFilled /></span>
          <span className="vm-rec-video-kind">{video.kind === 'merged' ? '合并成品' : '录制场次'}</span>
          {video.recording && <span className="vm-rec-video-live"><i className="vm-rec-dot is-blue" />录制中</span>}
          <span className="vm-rec-video-duration">{formatDuration(video.durationSec)}</span>
        </div>
        <div className="vm-rec-video-copy">
          <div className="vm-rec-video-title" title={video.title || ''}>{video.title || '无标题'}</div>
          <div className="vm-rec-video-owner">
            <VideoCameraOutlined />
            <span title={video.owner}>{video.owner}</span>
            <em>{formatDateTime(video.startMs, true)}</em>
          </div>
          <div className="vm-rec-video-meta">
            <span>{video.fileCount} 个文件</span>
            <span>{formatBytes(video.totalSize)}</span>
            {video.live?.danmaNum != null && <span>弹幕 {video.live.danmaNum}</span>}
          </div>
        </div>
      </button>
    )
  }

  const renderDirAvatar = (entry: RecordingOwnerSummary): JSX.Element => {
    const avatar = avatarUrlFor(entry.owner)
    return (
      <span className="vm-rv-dir-avatar">
        {avatar ? (
          <img
            src={avatar}
            alt=""
            referrerPolicy="no-referrer"
            loading="lazy"
            onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none' }}
          />
        ) : null}
        <span>{entry.owner.slice(0, 1).toUpperCase()}</span>
      </span>
    )
  }

  const renderDirItem = (entry: RecordingOwnerSummary): JSX.Element => {
    const isActive = owner === entry.owner
    return (
      <button
        key={entry.owner}
        type="button"
        className={`vm-rv-dir-item ${isActive ? 'is-active' : ''}`}
        onClick={() => setOwner(entry.owner)}
      >
        {renderDirAvatar(entry)}
        <div className="vm-rv-dir-copy">
          <div className="vm-rv-dir-name-row">
            <strong title={entry.owner}>{entry.owner}</strong>
            {entry.recording && (
              <span className="vm-rv-dir-rec"><i className="vm-rec-dot is-blue" />录制中</span>
            )}
          </div>
          <div className="vm-rv-dir-meta">
            <span>{platformLabel(entry.platform)}</span>
            <span>{entry.sessions ?? 0} 场</span>
            <span>{formatBytes(entry.size)}</span>
          </div>
          <div className="vm-rv-dir-latest">
            {entry.latest ? `${formatRelative(entry.latest)} · ${formatDateTime(entry.latest, true)}` : '暂无记录'}
          </div>
        </div>
      </button>
    )
  }

  const renderGroupHead = (group: OwnerGroup): JSX.Element => (
    <button
      key={group.owner}
      type="button"
      className="vm-rv-group-head"
      onClick={() => setOwner(group.owner)}
      title="查看该主播的全部录像"
    >
      {renderDirAvatar(group.summary || { owner: group.owner })}
      <div className="vm-rv-group-head-main">
        <div className="vm-rv-group-head-title">
          <strong title={group.owner}>{group.owner}</strong>
          {group.summary?.recording && (
            <span className="vm-rv-dir-rec"><i className="vm-rec-dot is-blue" />录制中</span>
          )}
        </div>
        <div className="vm-rv-group-head-meta">
          <span>{group.list.length} 场</span>
          <span>·</span>
          <span>合计 {formatBytes(group.list.reduce((s, v) => s + (v.totalSize || 0), 0))}</span>
          {group.summary?.latest && (
            <>
              <span>·</span>
              <span>最近开录 {formatDateTime(group.summary.latest, true)}</span>
            </>
          )}
        </div>
      </div>
      <span className="vm-rv-group-head-action">查看全部 →</span>
    </button>
  )

  const showEmpty = !loading && videos.length === 0

  return (
    <div className="vm-rec-panel vm-rv-panel">
      {preview && previewVideo && (
        <PreviewDock
          mediaKey={preview.mediaKey}
          title={`${previewVideo.owner} · ${previewVideo.title || '无标题'}`}
          subtitle={`${formatDateTime(previewVideo.startMs, true)} 开播 · 时长 ${formatDuration(previewVideo.durationSec)} · ${previewVideo.fileCount} 个文件 · ${formatBytes(previewVideo.totalSize)}`}
          poster={thumbFor(previewVideo.id)}
          url={preview.url}
          isHls={preview.isHls}
          loading={preview.loading}
          loadingText={preview.loadingText}
          error={preview.error}
          reloadToken={preview.reloadToken}
          notice={preview.notice || (previewVideo.recording ? '这场还在录制中，「跟录」会从文件开头按实时速度跟着看。' : undefined)}
          onRetry={handleRetryPreview}
          onClose={closePreview}
          onFatal={handleFatal}
          headerActions={(
            <>
              {previewVideo.recording && (
                <>
                  <Button
                    size="small"
                    type={preview.mode === 'live' ? 'primary' : 'text'}
                    onClick={() => { void playMode(previewVideo, 'live') }}
                  >实时直播</Button>
                  <Button
                    size="small"
                    type={preview.mode === 'follow' ? 'primary' : 'text'}
                    onClick={() => { void playMode(previewVideo, 'follow') }}
                  >跟录</Button>
                </>
              )}
              <Button
                size="small"
                type={preview.mode === 'vod' ? 'primary' : 'text'}
                onClick={() => { void playMode(previewVideo, 'vod') }}
              >{previewVideo.recording ? '已录部分' : '播放'}</Button>
              <a
                className="vm-rec-download-link"
                href={resolveMediaUrl(baseUrl, `/media/raw/${encodeURIComponent(previewVideo.id)}?download=1`)}
                download
                title="下载第一段原片"
              >
                <CloudDownloadOutlined /> 下载
              </a>
            </>
          )}
        />
      )}

      <div className="vm-rv-layout">
        <aside className="vm-rv-sidebar" aria-label="主播分类目录">
          <button
            type="button"
            className={`vm-rv-dir-item ${!owner ? 'is-active' : ''}`}
            onClick={() => setOwner('')}
          >
            <span className="vm-rv-dir-avatar vm-rv-dir-avatar--all">
              <TeamOutlined />
            </span>
            <div className="vm-rv-dir-copy">
              <div className="vm-rv-dir-name-row">
                <strong>全部主播</strong>
              </div>
              <div className="vm-rv-dir-meta">
                <span>{total} 个场次</span>
                {totalSize != null && <span>{formatBytes(totalSize)}</span>}
              </div>
            </div>
          </button>
          {ownerDir.map(renderDirItem)}
        </aside>

        <section className="vm-rv-main">
          <div className="vm-rec-toolbar">
            <div className="vm-rec-chips" role="tablist" aria-label="录像类型筛选">
              {kindChips.map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={kind === key}
                  className={`vm-rec-chip ${kind === key ? 'is-active' : ''}`}
                  onClick={() => setKind(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="vm-rec-toolbar-right">
              <Input
                allowClear
                prefix={<SearchOutlined />}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="搜索标题或主播"
                className="vm-rec-search"
              />
              <Button icon={<ReloadOutlined spin={loading} />} onClick={() => { void load({ offset: 0 }) }}>
                刷新
              </Button>
            </div>
          </div>

          <div className="vm-rec-library-line">
            <span><FileTextOutlined /> 共 {total} 个场次{totalSize != null ? ` · 共占用 ${formatBytes(totalSize)}` : ''}</span>
            <span>点击任意卡片，在上方直接预览</span>
          </div>

          {error && (
            <div className="vm-rec-inline-alert is-error">
              <span>{error}</span>
              <Button size="small" onClick={() => { void load({ offset: 0 }) }}>重试</Button>
            </div>
          )}

          {loading && videos.length === 0 ? (
            <div className="vm-rec-loading"><Spin /><span>正在扫描录像库…</span></div>
          ) : showEmpty ? (
            <div className="vm-rec-empty">
              <span className="vm-rec-empty-icon"><PlayCircleFilled /></span>
              <strong>{q || owner || kind !== 'all' ? '没有符合条件的录像' : '录像库还是空的'}</strong>
              <p>{q || owner || kind !== 'all' ? '换个关键词或筛选条件试试。' : '开始录制后，录制场次和合并成品会自动出现在这里。'}</p>
            </div>
          ) : (
            <>
              {owner && (
                <div className="vm-rv-single-head">
                  {renderDirAvatar(selectedSummary || { owner })}
                  <div className="vm-rv-single-head-main">
                    <div className="vm-rv-group-head-title">
                      <strong title={owner}>{owner}</strong>
                      {selectedSummary?.recording && (
                        <span className="vm-rv-dir-rec"><i className="vm-rec-dot is-blue" />录制中</span>
                      )}
                    </div>
                    <div className="vm-rv-group-head-meta">
                      <span>{platformLabel(selectedSummary?.platform)}</span>
                      <span>·</span>
                      <span>当前筛选出 {videos.length} 场</span>
                      {selectedSummary?.size != null && (
                        <>
                          <span>·</span>
                          <span>合计 {formatBytes(selectedSummary.size)}</span>
                        </>
                      )}
                      {selectedSummary?.latest && (
                        <>
                          <span>·</span>
                          <span>最近开录 {formatDateTime(selectedSummary.latest, true)}</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {owner ? (
                <div className="vm-rec-video-grid">
                  {videos.map(renderCard)}
                </div>
              ) : (
                groups.map((group) => (
                  <section className="vm-rv-group" key={group.owner}>
                    {renderGroupHead(group)}
                    <div className="vm-rec-video-grid">
                      {group.list.map(renderCard)}
                    </div>
                  </section>
                ))
              )}

              {videos.length < total && (
                <div className="vm-rec-load-more">
                  <Button
                    loading={loadingMore}
                    onClick={() => { void load({ offset: videos.length, append: true }) }}
                  >
                    加载更多（已显示 {videos.length} / {total}）
                  </Button>
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  )
}

export default VideosPanel
