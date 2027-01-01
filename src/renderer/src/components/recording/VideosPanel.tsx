// VideosPanel.tsx - 原生录像回放：左侧主播分类目录 + 右侧按主播分组的片段区，页内预览、转码进度、分页加载更多
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Input, Spin, message } from 'antd'
import {
  CloudDownloadOutlined,
  DesktopOutlined,
  FileTextOutlined,
  PlayCircleFilled,
  ReloadOutlined,
  SearchOutlined,
  TeamOutlined,
} from '@ant-design/icons'
import PreviewDock from './VideoPreviewPlayer'
import VideoCard from './VideoCard'
import { OwnerDirAvatar, OwnerDirItem, OwnerGroupHead, platformLabel } from './OwnerDirectory'
import { useVideoPreview } from './useVideoPreview'
import { buildOwnerDirectory, groupVideosByOwner } from './videoLibraryModel'
import {
  formatApiError,
  formatBytes,
  formatDateTime,
  formatDuration,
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

function VideosPanel({ baseUrl, rooms, ownerPreset }: VideosPanelProps): JSX.Element {
  const [videos, setVideos] = useState<RecordingVideo[]>([])
  const [owners, setOwners] = useState<RecordingOwnerSummary[]>([])
  const [total, setTotal] = useState(0)
  const [totalSize, setTotalSize] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [mergingId, setMergingId] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [owner, setOwner] = useState('')
  const [kind, setKind] = useState<VideoKindFilter>('all')

  const hasLoadedRef = useRef(false)
  // 进行中的 load 计数：静默轮询发现上一次还没回来就跳过，避免弱网堆积请求
  const loadInFlightRef = useRef(0)
  const loadedCountRef = useRef(0)
  const videosRef = useRef<RecordingVideo[]>([])

  const {
    preview,
    activeId,
    playMode,
    openVideo,
    closePreview,
    handleFatal,
    handleRetryPreview,
  } = useVideoPreview({ baseUrl, rooms })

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
    // 静默轮询按当前已加载条数补齐第一页，避免点过「加载更多」后一刷新就被砍回 60 条
    const limit = options.silent && !options.append && loadedCountRef.current > 60
      ? Math.min(1000, loadedCountRef.current)
      : 60
    loadInFlightRef.current += 1
    if (options.append) setLoadingMore(true)
    else if (!options.silent) setLoading(true)
    if (!options.silent) setError('')
    try {
      const data = await recRequest<RecordingVideoList>(buildQuery(offset, limit, q, owner, kind))
      if (!hasLoadedRef.current) hasLoadedRef.current = true
      const next = options.append
        ? [...videosRef.current, ...(data.list || [])]
        : (data.list || [])
      videosRef.current = next
      loadedCountRef.current = next.length
      setVideos(next)
      setOwners(data.owners || [])
      setTotal(data.total || 0)
      const st = data.stats as { totalSize?: number } | undefined
      if (st && typeof st.totalSize === 'number') setTotalSize(st.totalSize)
      setError('')
    } catch (e) {
      if (!options.silent) setError(formatApiError(e, '读取录像库失败'))
    } finally {
      loadInFlightRef.current = Math.max(0, loadInFlightRef.current - 1)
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
  // 主进程推送可用时定时轮询只做兜底（放宽到 20 秒），并订阅推送做 300ms 防抖即时刷新。
  useEffect(() => {
    const pushAvailable = typeof window.api?.onRecordingUpdated === 'function'
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      if (loadInFlightRef.current > 0) return
      void load({ offset: 0, silent: true })
    }, pushAvailable ? 20000 : 8000)

    let pushTimer: number | null = null
    let offPush: (() => void) | null = null
    if (pushAvailable) {
      offPush = window.api.onRecordingUpdated((event) => {
        if (event.type !== 'data' && event.type !== 'overview' && event.type !== 'status') return
        if (pushTimer != null) window.clearTimeout(pushTimer)
        pushTimer = window.setTimeout(() => {
          pushTimer = null
          if (document.visibilityState === 'hidden') return
          if (loadInFlightRef.current > 0) return
          void load({ offset: 0, silent: true })
        }, 300)
      })
    }
    return () => {
      window.clearInterval(timer)
      if (pushTimer != null) window.clearTimeout(pushTimer)
      if (typeof offPush === 'function') offPush()
    }
  }, [load])

  const kindChips = useMemo<Array<[VideoKindFilter, string]>>(() => [
    ['all', '全部'],
    ['recording', '正在录制'],
    ['record', '录制场次'],
    ['merged', '合并成品'],
  ], [])

  const ownerDir = useMemo<RecordingOwnerSummary[]>(() => buildOwnerDirectory(owners, videos), [owners, videos])

  // 「全部主播」视图下按已加载片段在客户端分组；后端分页按场次进行，分组内只包含已加载的片段。
  const groups = useMemo(() => groupVideosByOwner(videos, ownerDir), [videos, ownerDir])

  const selectedSummary = owner ? ownerDir.find((o) => o.owner === owner) : undefined

  const avatarUrlFor = (ownerName: string): string | undefined => {
    const room = rooms.find((r) => r.owner === ownerName || r.name === ownerName)
    return room?.avatar || undefined
  }

  const previewVideo = preview?.video || null
  const thumbFor = useCallback((id: string, version?: number): string => {
    const url = resolveMediaUrl(baseUrl, `/api/videos/${encodeURIComponent(id)}/thumb`)
    return version != null ? `${url}?v=${version}` : url
  }, [baseUrl])
  const thumbOf = useCallback((video: RecordingVideo): string => thumbFor(video.id, video.recording ? video.totalSize : undefined), [thumbFor])

  const handleOpenStandalone = useCallback(async (video: RecordingVideo): Promise<void> => {
    if (!window.api?.openRecordingPlayer) {
      message.warning('当前版本不支持独立播放器窗口')
      return
    }
    try {
      const res = await window.api.openRecordingPlayer({
        videoId: video.id,
        baseUrl,
        title: `${video.owner} · ${video.title || '无标题'}`,
        poster: thumbOf(video),
      })
      if (res && res.success === false) {
        message.error(res.message || '打开独立播放器失败')
        return
      }
      // 独立窗口接管播放：关闭主窗口页内预览，避免两路同时播放
      closePreview()
    } catch (e) {
      message.error(formatApiError(e, '打开独立播放器失败'))
    }
  }, [baseUrl, closePreview, thumbOf])

  const handleDownloadMerged = useCallback(async (video: RecordingVideo): Promise<void> => {
    try {
      const r = await recRequest<RecordingPlayResult>(`/api/videos/${encodeURIComponent(video.id)}/play`)
      if (!r.ready || !r.url) {
        message.info('完整 MP4 正在转封装，请稍后再点下载')
        return
      }
      const a = document.createElement('a')
      a.href = resolveMediaUrl(baseUrl, r.url)
      a.download = `${video.owner}-${video.title || video.id}.mp4`
      document.body.appendChild(a)
      a.click()
      a.remove()
    } catch (e) {
      message.error(formatApiError(e, '准备完整 MP4 失败'))
    }
  }, [baseUrl])

  const handleMergeVideo = useCallback(async (video: RecordingVideo): Promise<void> => {
    if (!window.api?.mergeRecordingVideo || mergingId) return
    setMergingId(video.id)
    try {
      const res = await window.api.mergeRecordingVideo(video.id)
      if (res && res.success === false) message.error(res.message || '合并这一场失败')
      else {
        const name = res?.data?.outputPath?.split(/[\\/]/).pop()
        message.success(name ? `已合并为 ${name}` : '已合并为 MP4')
        void load({ offset: 0 })
      }
    } catch (e) {
      message.error(formatApiError(e, '合并这一场失败'))
    } finally {
      setMergingId(null)
    }
  }, [load, mergingId])

  const showEmpty = !loading && videos.length === 0

  return (
    <div className="vm-rec-panel vm-rv-panel">
      {preview && previewVideo && (
        <PreviewDock
          baseUrl={baseUrl}
          mediaKey={preview.mediaKey}
          title={`${previewVideo.owner} · ${previewVideo.title || '无标题'}`}
          subtitle={`${formatDateTime(previewVideo.startMs, true)} 开播 · 时长 ${formatDuration(previewVideo.durationSec)} · ${previewVideo.fileCount} 个文件 · ${formatBytes(previewVideo.totalSize)}`}
          poster={thumbOf(previewVideo)}
          url={preview.url}
          isHls={preview.isHls}
          isFlv={preview.isFlv}
          playlist={preview.playlist}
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
              <Button
                size="small"
                type="text"
                icon={<DesktopOutlined />}
                onClick={() => { void handleOpenStandalone(previewVideo) }}
                title="在独立窗口播放（可置顶或拖到副屏）"
              >
                独立窗口
              </Button>
              {!previewVideo.recording && previewVideo.kind !== 'merged' && (
                <Button
                  size="small"
                  type="text"
                  loading={mergingId === previewVideo.id}
                  onClick={() => { void handleMergeVideo(previewVideo) }}
                  title="无损合并这一场到合并输出目录"
                >
                  合并这一场
                </Button>
              )}
              <Button
                size="small"
                type="text"
                onClick={() => { void handleDownloadMerged(previewVideo) }}
                title="转封装为完整 MP4 并下载"
              >
                下载完整 MP4
              </Button>
              <a
                className="vm-rec-download-link"
                href={resolveMediaUrl(baseUrl, `/media/raw/${encodeURIComponent(previewVideo.id)}?download=1`)}
                download
                title="下载第一段原片"
              >
                <CloudDownloadOutlined /> 下载首段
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
          {ownerDir.map((entry) => (
            <OwnerDirItem
              key={entry.owner}
              entry={entry}
              active={owner === entry.owner}
              avatarUrl={avatarUrlFor(entry.owner)}
              onSelect={setOwner}
            />
          ))}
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

          <div className="vm-rv-scroll">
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
                  <OwnerDirAvatar owner={owner} avatar={avatarUrlFor(owner)} />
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
                  {videos.map((video) => (
                    <VideoCard
                      key={video.id}
                      video={video}
                      active={activeId === video.id}
                      thumbUrl={thumbOf(video)}
                      onOpen={openVideo}
                    />
                  ))}
                </div>
              ) : (
                groups.map((group) => (
                  <section className="vm-rv-group" key={group.owner}>
                    <OwnerGroupHead
                      owner={group.owner}
                      list={group.list}
                      summary={group.summary}
                      avatarUrl={avatarUrlFor(group.owner)}
                      onSelect={setOwner}
                    />
                    <div className="vm-rec-video-grid">
                      {group.list.map((video) => (
                        <VideoCard
                          key={video.id}
                          video={video}
                          active={activeId === video.id}
                          thumbUrl={thumbOf(video)}
                          onOpen={openVideo}
                        />
                      ))}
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
          </div>
        </section>
      </div>
    </div>
  )
}

export default VideosPanel
