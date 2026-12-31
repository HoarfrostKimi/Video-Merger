// RoomsPanel.tsx - 原生监控室：房间卡片、筛选、录制控制、备注/删除与页内直播预览
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Dropdown, Input, Modal, Spin, Tooltip, message } from 'antd'
import type { MenuProps } from 'antd'
import {
  AppstoreOutlined,
  CaretRightOutlined,
  DeleteOutlined,
  EditOutlined,
  EllipsisOutlined,
  EyeOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  ScissorOutlined,
  SearchOutlined,
  VideoCameraOutlined,
  WifiOutlined,
} from '@ant-design/icons'
import PreviewDock, { type PreviewFatalKind } from './VideoPreviewPlayer'
import {
  formatApiError,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRelative,
  recRequest,
  resolveMediaUrl,
  type RecordingOverview,
  type RecordingRoom,
  type RecordingVideoList,
} from './recordingApi'

interface RoomsPanelProps {
  baseUrl: string
  rooms: RecordingRoom[]
  overview: RecordingOverview | null
  loading: boolean
  refreshing: boolean
  error: string
  onRefresh: (force?: boolean) => Promise<void>
  onShowVideos: (owner: string) => void
  onAddToMonitorWall?: (room: RecordingRoom) => void
}

type RoomFilter = 'all' | 'recording' | 'living' | 'off'

interface RoomPreviewState {
  mediaKey: string
  roomId: string
  mode: 'live' | 'follow'
  title: string
  subtitle: string
  url: string | null
  loading: boolean
  error: string
  reloadToken: number
  notice?: string
}

function roomPrimary(room: RecordingRoom): { act: 'preview' | 'start' | 'toggle'; label: string; icon: JSX.Element } {
  if (room.recording) return { act: 'preview', label: '看直播', icon: <EyeOutlined /> }
  if (room.living) return { act: 'start', label: '开始录制', icon: <PlayCircleOutlined /> }
  if (room.autoCheck) return { act: 'start', label: '手动录制', icon: <PlayCircleOutlined /> }
  return { act: 'toggle', label: '开启监控', icon: <WifiOutlined /> }
}

function RoomsPanel({
  baseUrl,
  rooms,
  overview,
  loading,
  refreshing,
  error,
  onRefresh,
  onShowVideos,
  onAddToMonitorWall,
}: RoomsPanelProps): JSX.Element {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<RoomFilter>('all')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [preview, setPreview] = useState<RoomPreviewState | null>(null)
  const [editing, setEditing] = useState<RecordingRoom | null>(null)
  const [remarkDraft, setRemarkDraft] = useState('')
  const [savingRemark, setSavingRemark] = useState(false)

  const seqRef = useRef(0)
  const stopKeyRef = useRef<string | null>(null)
  const retryCountRef = useRef(0)
  const previewRef = useRef<RoomPreviewState | null>(null)
  previewRef.current = preview

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const stopSession = useCallback((key: string | null): void => {
    if (!key) return
    void recRequest(`/api/hls/${encodeURIComponent(key)}/stop`, { method: 'POST' }).catch(() => undefined)
  }, [])

  const closePreview = useCallback((): void => {
    seqRef.current += 1
    retryCountRef.current = 0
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
    if (resetRetries) retryCountRef.current = 0
    stopSession(stopKeyRef.current)
    stopKeyRef.current = null
    setPreview({
      mediaKey: `live-${room.id}-${Date.now()}`,
      roomId: room.id,
      mode: 'live',
      title: `${room.name} · 直播预览`,
      subtitle: room.title || (room.living ? '正在直播' : '正在接直播流'),
      url: null,
      loading: true,
      error: '',
      reloadToken: 0,
    })
    try {
      const res = await recRequest<{ url: string; key: string }>(`/api/rooms/${encodeURIComponent(room.id)}/live`, { method: 'POST' })
      if (seq !== seqRef.current) {
        stopSession(res.key)
        return
      }
      stopKeyRef.current = res.key
      setPreview({
        mediaKey: `live-${room.id}-${res.key}`,
        roomId: room.id,
        mode: 'live',
        title: `${room.name} · 直播预览`,
        subtitle: room.title || '实时直播流',
        url: resolveMediaUrl(baseUrl, res.url),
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
    if (retryCountRef.current < 3) {
      retryCountRef.current += 1
      if (cur.mode === 'live') void startLivePreview(room, false)
      else void startFollowManual(room)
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

  const handlePrimary = useCallback(async (room: RecordingRoom): Promise<void> => {
    const p = roomPrimary(room)
    if (p.act === 'preview') {
      void startLivePreview(room)
      return
    }
    if (busyId) return
    setBusyId(room.id)
    try {
      if (p.act === 'toggle') {
        await recRequest(`/api/rooms/${encodeURIComponent(room.id)}`, {
          method: 'PUT',
          body: { autoCheck: !room.autoCheck },
        })
        message.success(room.autoCheck ? '已暂停监控' : '已开启监控')
      } else {
        await recRequest(`/api/rooms/${encodeURIComponent(room.id)}/start`, { method: 'POST' })
        message.success('已开始录制')
      }
      await onRefresh(true)
    } catch (e) {
      message.error(formatApiError(e, '操作失败'))
    } finally {
      setBusyId(null)
    }
  }, [busyId, onRefresh, startLivePreview])

  const runRoomAction = useCallback(async (room: RecordingRoom, act: string): Promise<void> => {
    if (busyId) return
    if (act === 'stop') {
      const ok = await new Promise<boolean>((resolve) => {
        Modal.confirm({
          title: '停止录制',
          content: `确定停止录制「${room.name}」吗？正在录的这一场会收尾保存。`,
          okText: '停止录制',
          okButtonProps: { danger: true },
          cancelText: '取消',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        })
      })
      if (!ok) return
    }
    if (act === 'remove') {
      const ok = await new Promise<boolean>((resolve) => {
        Modal.confirm({
          title: '删除直播间',
          content: `确定把「${room.name}」从录播列表里删掉吗？只删配置，已录的视频文件不受影响。`,
          okText: '删除',
          okButtonProps: { danger: true },
          cancelText: '取消',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        })
      })
      if (!ok) return
    }
    setBusyId(room.id)
    try {
      if (act === 'stop' || act === 'cut' || act === 'start') {
        await recRequest(`/api/rooms/${encodeURIComponent(room.id)}/${act}`, { method: 'POST' })
        message.success(act === 'stop' ? '已停止录制' : act === 'cut' ? '已切割分段' : '已开始录制')
      } else if (act === 'remove') {
        await recRequest(`/api/rooms/${encodeURIComponent(room.id)}`, { method: 'DELETE' })
        if (previewRef.current?.roomId === room.id) closePreview()
        message.success('已删除直播间')
      } else if (act === 'toggle') {
        await recRequest(`/api/rooms/${encodeURIComponent(room.id)}`, {
          method: 'PUT',
          body: { autoCheck: !room.autoCheck },
        })
        message.success(room.autoCheck ? '已暂停监控' : '已开启监控')
      }
      await onRefresh(true)
    } catch (e) {
      message.error(formatApiError(e, '操作失败'))
    } finally {
      setBusyId(null)
    }
  }, [busyId, closePreview, onRefresh])

  const openRemarkEditor = (room: RecordingRoom): void => {
    setEditing(room)
    setRemarkDraft(room.remarks || room.name || '')
  }

  const saveRemark = async (): Promise<void> => {
    if (!editing) return
    setSavingRemark(true)
    try {
      await recRequest(`/api/rooms/${encodeURIComponent(editing.id)}`, {
        method: 'PUT',
        body: { remarks: remarkDraft.trim() },
      })
      message.success('备注已保存')
      setEditing(null)
      await onRefresh(true)
    } catch (e) {
      message.error(formatApiError(e, '保存备注失败'))
    } finally {
      setSavingRemark(false)
    }
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rooms.filter((room) => {
      if (filter === 'recording' && !room.recording) return false
      if (filter === 'living' && !room.living) return false
      if (filter === 'off' && (room.autoCheck || room.recording)) return false
      if (!q) return true
      return [room.name, room.owner, room.title, room.remarks, room.platform, room.channelId]
        .some((v) => String(v || '').toLowerCase().includes(q))
    })
  }, [rooms, filter, query])

  const counts = useMemo(() => ({
    all: rooms.length,
    recording: rooms.filter((r) => r.recording).length,
    living: rooms.filter((r) => r.living).length,
    off: rooms.filter((r) => !r.autoCheck && !r.recording).length,
  }), [rooms])

  const buildMenu = (room: RecordingRoom): MenuProps['items'] => {
    const items: NonNullable<MenuProps['items']> = []
    if (onAddToMonitorWall) {
      items.push({
        key: 'add-to-wall',
        icon: <AppstoreOutlined />,
        label: '加入监控室',
        onClick: () => onAddToMonitorWall(room),
      })
    }
    if (room.living) {
      items.push({ key: 'live-preview', icon: <EyeOutlined />, label: '页内看直播', onClick: () => { void startLivePreview(room) } })
    }
    if (room.recording) {
      items.push({ key: 'follow-preview', icon: <VideoCameraOutlined />, label: '页内跟录预览', onClick: () => { void startFollowManual(room) } })
    }
    items.push({ key: 'videos', icon: <PlayCircleOutlined />, label: '看 TA 的录像', onClick: () => onShowVideos(room.owner || room.name) })
    if (room.living || room.autoCheck) {
      items.push({
        key: 'record',
        icon: room.recording ? <PauseCircleOutlined /> : <PlayCircleOutlined />,
        label: room.recording ? '停止录制' : '开始录制',
        disabled: !!busyId,
        onClick: () => { void runRoomAction(room, room.recording ? 'stop' : 'start') },
      })
    }
    if (room.recording) {
      items.push({ key: 'cut', icon: <ScissorOutlined />, label: '切割分段', disabled: !!busyId, onClick: () => { void runRoomAction(room, 'cut') } })
    }
    items.push({ key: 'toggle', icon: <WifiOutlined />, label: room.autoCheck ? '暂停自动监控' : '开启自动监控', disabled: !!busyId, onClick: () => { void runRoomAction(room, 'toggle') } })
    items.push({ key: 'remark', icon: <EditOutlined />, label: '编辑备注名', onClick: () => openRemarkEditor(room) })
    items.push({ type: 'divider' })
    items.push({
      key: 'remove',
      danger: true,
      icon: <DeleteOutlined />,
      label: '删除直播间',
      disabled: !!busyId,
      onClick: () => { void runRoomAction(room, 'remove') },
    })
    return items
  }

  const diskFree = overview?.disk?.free
  const diskTotal = overview?.disk?.total

  return (
    <div className="vm-rec-panel">
      {preview && (
        <PreviewDock
          mediaKey={preview.mediaKey}
          title={preview.title}
          subtitle={preview.subtitle}
          url={preview.url}
          isHls
          loading={preview.loading}
          loadingText="正在接直播流，请稍等…"
          error={preview.error}
          notice={preview.notice}
          reloadToken={preview.reloadToken}
          onRetry={handleRetryPreview}
          onClose={closePreview}
          onFatal={handlePreviewFatal}
          headerActions={(
            <>
              <Button size="small" type="text" onClick={() => {
                const room = rooms.find((r) => r.id === preview.roomId)
                if (room) void startLivePreview(room)
              }}>看直播</Button>
              <Button size="small" type="text" onClick={() => {
                const room = rooms.find((r) => r.id === preview.roomId)
                if (room) void startFollowManual(room)
              }}>跟录</Button>
            </>
          )}
        />
      )}

      <div className="vm-rec-overview">
        <div className="vm-rec-stat">
          <span className="vm-rec-stat-label">直播间</span>
          <strong>{overview?.rooms?.total ?? rooms.length}</strong>
          <small>个已添加</small>
        </div>
        <div className="vm-rec-stat is-live">
          <span className="vm-rec-stat-label"><i className="vm-rec-dot is-red" />正在直播</span>
          <strong>{overview?.rooms?.living ?? counts.living}</strong>
          <small>个直播间</small>
        </div>
        <div className="vm-rec-stat is-recording">
          <span className="vm-rec-stat-label"><i className="vm-rec-dot is-blue" />正在录制</span>
          <strong>{overview?.rooms?.recording ?? counts.recording}</strong>
          <small>个任务进行中</small>
        </div>
        <div className="vm-rec-stat">
          <span className="vm-rec-stat-label">自动监控</span>
          <strong>{overview?.rooms?.monitoring ?? rooms.filter((r) => r.autoCheck).length}</strong>
          <small>个已开启</small>
        </div>
        <div className="vm-rec-stat is-disk">
          <span className="vm-rec-stat-label">录制盘剩余</span>
          <strong>{diskFree != null ? formatBytes(diskFree) : '—'}</strong>
          <small>{diskTotal ? `共 ${formatBytes(diskTotal)}` : '磁盘信息读取中'}</small>
        </div>
      </div>

      <div className="vm-rec-toolbar">
        <div className="vm-rec-chips" role="tablist" aria-label="直播间筛选">
          {([
            ['all', '全部', counts.all],
            ['recording', '录制中', counts.recording],
            ['living', '直播中', counts.living],
            ['off', '未监控', counts.off],
          ] as Array<[RoomFilter, string, number]>).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className={`vm-rec-chip ${filter === key ? 'is-active' : ''}`}
              onClick={() => setFilter(key)}
            >
              {label}
              <em>{count}</em>
            </button>
          ))}
        </div>
        <div className="vm-rec-toolbar-right">
          <Input
            allowClear
            size="middle"
            prefix={<SearchOutlined />}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索主播、直播间标题或备注"
            className="vm-rec-search"
          />
          <Tooltip title="刷新房间状态">
            <Button icon={<ReloadOutlined spin={refreshing} />} disabled={refreshing} onClick={() => { void onRefresh(true) }}>
              刷新
            </Button>
          </Tooltip>
        </div>
      </div>

      {error && (
        <div className="vm-rec-inline-alert is-error">
          <span>{error}</span>
          <Button size="small" onClick={() => { void onRefresh(true) }}>重试</Button>
        </div>
      )}

      {loading && rooms.length === 0 ? (
        <div className="vm-rec-loading"><Spin /><span>正在读取直播间列表…</span></div>
      ) : filtered.length === 0 ? (
        <div className="vm-rec-empty">
          <span className="vm-rec-empty-icon"><VideoCameraOutlined /></span>
          <strong>{rooms.length === 0 ? '还没有添加直播间' : '没有符合条件的直播间'}</strong>
          <p>{rooms.length === 0 ? '点右上角「快捷添加」，粘贴分享文案或填房间号即可开始监控。' : '试试换个筛选条件或清空搜索关键词。'}</p>
        </div>
      ) : (
        <div className="vm-rec-room-grid">
          {filtered.map((room) => {
            const primary = roomPrimary(room)
            const isThisPreview = preview?.roomId === room.id
            const name = room.name || room.owner || room.channelId || '未命名直播间'
            const initial = name.slice(0, 1).toUpperCase()
            const liveSec = room.living && room.liveStartMs ? Math.max(0, Math.round((now - room.liveStartMs) / 1000)) : null
            return (
              <article
                key={room.id}
                className={`vm-rec-room ${room.recording ? 'is-recording' : ''} ${room.living ? 'is-living' : ''} ${isThisPreview ? 'is-previewing' : ''}`}
              >
                <div className="vm-rec-room-head">
                  <button
                    type="button"
                    className="vm-rec-avatar"
                    title={room.living || room.recording ? '点击在页面内预览' : name}
                    onClick={() => {
                      if (room.recording) void startLivePreview(room)
                      else if (room.living) void startLivePreview(room)
                    }}
                  >
                    {room.avatar ? (
                      <img
                        src={room.avatar}
                        alt=""
                        referrerPolicy="no-referrer"
                        loading="lazy"
                        onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none' }}
                      />
                    ) : null}
                    <span>{initial}</span>
                  </button>
                  <div className="vm-rec-room-main">
                    <div className="vm-rec-room-title-row">
                      <h3 title={name}>{name}</h3>
                      {room.remarks && room.remarks !== name && <span className="vm-rec-remark" title={room.remarks}>{room.remarks}</span>}
                    </div>
                    <div className="vm-rec-badges">
                      <span className="vm-rec-badge is-platform">{room.platform || '直播平台'}</span>
                      {room.living && <span className="vm-rec-badge is-live"><i className="vm-rec-dot is-red" />直播中</span>}
                      {room.recording && <span className="vm-rec-badge is-recording"><i className="vm-rec-dot is-blue" />录制中</span>}
                      {!room.autoCheck && <span className="vm-rec-badge is-off">未监控</span>}
                      {room.state === 'check-error' && <span className="vm-rec-badge is-error">检查出错</span>}
                    </div>
                  </div>
                  <Button
                    className="vm-rec-room-primary"
                    type={primary.act === 'preview' ? 'default' : 'primary'}
                    size="small"
                    icon={primary.icon}
                    loading={busyId === room.id}
                    onClick={() => { void handlePrimary(room) }}
                  >
                    {primary.label}
                  </Button>
                  <Dropdown menu={{ items: buildMenu(room) }} trigger={['click']} placement="bottomRight">
                    <Button size="small" type="text" icon={<EllipsisOutlined />} aria-label="更多操作" />
                  </Dropdown>
                </div>

                <div className="vm-rec-room-live-title" title={room.title || ''}>
                  {room.living ? (room.title || '正在直播') : room.state === 'check-error' ? '检查直播间状态失败，稍后会自动重试' : '当前未开播'}
                </div>

                <div className="vm-rec-room-meta">
                  {room.living && room.liveStartMs && (
                    <span><em>已播</em><b>{formatDuration(liveSec)}</b></span>
                  )}
                  {room.recording && room.recordTime && (
                    <span><em>录制</em><b>{room.recordTime}</b></span>
                  )}
                  {room.recording && room.recordSize && (
                    <span><em>体积</em><b>{room.recordSize}</b></span>
                  )}
                  {!room.living && room.lastRecordMs && (
                    <span><em>上次录制</em><b>{formatDateTime(room.lastRecordMs)}</b><i>{formatRelative(room.lastRecordMs)}</i></span>
                  )}
                  {!room.living && !room.lastRecordMs && (
                    <span><em>状态</em><b>还没录过</b></span>
                  )}
                </div>

                {room.recording && (
                  <div className="vm-rec-record-strip">
                    <div className="vm-rec-record-cell">
                      <span>实时码率</span>
                      <strong>{room.recordRate || '测码率…'}</strong>
                    </div>
                    <div className="vm-rec-record-cell">
                      <span>录制分辨率</span>
                      <strong>{room.recordRes || '检测中…'}</strong>
                    </div>
                    <div className="vm-rec-record-cell">
                      <span>画质检测</span>
                      <strong className={room.recordOk === true ? 'is-ok' : room.recordOk === false ? 'is-bad' : 'is-wait'}>
                        {room.recordOkLabel || '检测中'}
                      </strong>
                    </div>
                  </div>
                )}

                <div className="vm-rec-room-foot">
                  <span className="vm-rec-room-channel" title={room.url || room.channelId || ''}>
                    {room.recording ? `文件：${room.recordFile ? room.recordFile.split(/[\\/]/).pop() : '录制中'}` : (room.url || room.channelId || '—')}
                  </span>
                  {isThisPreview && <span className="vm-rec-preview-tag"><i className="vm-rec-dot is-blue" />页内预览中</span>}
                </div>
              </article>
            )
          })}
        </div>
      )}

      <Modal
        open={!!editing}
        title={editing ? `编辑备注 · ${editing.name}` : '编辑备注'}
        okText="保存"
        cancelText="取消"
        confirmLoading={savingRemark}
        onOk={() => { void saveRemark() }}
        onCancel={() => { if (!savingRemark) setEditing(null) }}
      >
        <div className="vm-rec-modal-tip">备注名只影响这个 App 里的显示，不会修改直播平台上的主播名；留空恢复使用主播名。</div>
        <Input
          value={remarkDraft}
          onChange={(e) => setRemarkDraft(e.target.value)}
          maxLength={40}
          placeholder={editing?.name || '备注名'}
          onPressEnter={() => { void saveRemark() }}
        />
      </Modal>
    </div>
  )
}

export default RoomsPanel
