// RoomsPanel.tsx - 原生监控室：直播间概览、筛选、录制控制、备注/删除与页内直播预览
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Input, Modal, Select, Spin, Tooltip, message } from 'antd'
import type { MenuProps } from 'antd'
import {
  AppstoreOutlined,
  DeleteOutlined,
  EditOutlined,
  EyeOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  ScissorOutlined,
  SearchOutlined,
  VideoCameraOutlined,
  WifiOutlined,
} from '@ant-design/icons'
import PreviewDock from './VideoPreviewPlayer'
import RoomCard, { roomPrimary } from './RoomCard'
import { useRoomPreview } from './useRoomPreview'
import { countRooms, filterRooms, type RoomFilter } from './roomsModel'
import {
  SEGMENT_OPTIONS,
  qualityOptionsForPlatform,
  withCurrentOption,
  type PresetOption,
} from './recorderSettingOptions'
import {
  formatApiError,
  formatBytes,
  recRequest,
  type RecordingOverview,
  type RecordingRoom,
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
  const [editing, setEditing] = useState<RecordingRoom | null>(null)
  const [remarkDraft, setRemarkDraft] = useState('')
  // 空串 '' = 跟随全局（不覆盖）；其余为平台画质选项的实际值
  const [qualityDraft, setQualityDraft] = useState<string | number>('')
  const [segmentDraft, setSegmentDraft] = useState<number | null>(null)
  const [recorderTypeDraft, setRecorderTypeDraft] = useState('')
  const [savingRemark, setSavingRemark] = useState(false)

  const {
    preview,
    closePreview,
    startLivePreview,
    startFollowManual,
    handlePreviewFatal,
    handleRetryPreview,
  } = useRoomPreview({ baseUrl, rooms })

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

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
        if (preview?.roomId === room.id) closePreview()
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
  }, [busyId, preview, closePreview, onRefresh])

  const openRoomEditor = (room: RecordingRoom): void => {
    const ov = room.overrides || null
    setEditing(room)
    setRemarkDraft(room.remarks || room.name || '')
    setQualityDraft(ov && ov.quality !== undefined && ov.quality !== null ? ov.quality : '')
    setSegmentDraft(ov && ov.segment !== undefined && ov.segment !== null && ov.segment !== '' ? Number(ov.segment) : null)
    setRecorderTypeDraft(ov && typeof ov.recorderType === 'string' ? ov.recorderType : '')
  }

  const saveRoomSettings = async (): Promise<void> => {
    if (!editing) return
    setSavingRemark(true)
    try {
      // 空值统一传 null：清除房间级覆写，回落到全局设置；纯数字字符串（旧配置）按数字提交
      const quality =
        qualityDraft === '' ? null : typeof qualityDraft === 'string' && /^\d+$/.test(qualityDraft) ? Number(qualityDraft) : qualityDraft
      await recRequest(`/api/rooms/${encodeURIComponent(editing.id)}`, {
        method: 'PUT',
        body: {
          remarks: remarkDraft.trim(),
          quality,
          segment: segmentDraft === null || segmentDraft === undefined ? null : Number(segmentDraft),
          recorderType: recorderTypeDraft === '' ? null : recorderTypeDraft,
        },
      })
      message.success('房间设置已保存')
      setEditing(null)
      await onRefresh(true)
    } catch (e) {
      message.error(formatApiError(e, '保存房间设置失败'))
    } finally {
      setSavingRemark(false)
    }
  }

  const filtered = useMemo(() => filterRooms(rooms, filter, query), [rooms, filter, query])

  const counts = useMemo(() => countRooms(rooms), [rooms])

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
    items.push({ key: 'remark', icon: <EditOutlined />, label: '编辑房间设置', onClick: () => openRoomEditor(room) })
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

  // 房间编辑弹窗的下拉选项：第一项总是「跟随全局」，其余按该直播间所属平台给出可读画质
  const segmentOptions: Array<PresetOption<string | number>> = [
    { value: '', label: '跟随全局（推荐）' },
    ...SEGMENT_OPTIONS,
  ]
  const qualityOptions: Array<PresetOption<string | number>> = [
    { value: '', label: '跟随全局（推荐）' },
    ...withCurrentOption(
      qualityOptionsForPlatform(editing?.platform, editing?.providerId),
      qualityDraft === '' ? null : qualityDraft,
      (v) => String(v)
    ),
  ]

  return (
    <div className="vm-rec-panel">
      {preview && (
        <PreviewDock
          mediaKey={preview.mediaKey}
          title={preview.title}
          subtitle={preview.subtitle}
          url={preview.url}
          isHls={!preview.isFlv}
          isFlv={!!preview.isFlv}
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
          {filtered.map((room) => (
            <RoomCard
              key={room.id}
              room={room}
              now={now}
              busy={busyId === room.id}
              previewing={preview?.roomId === room.id}
              menuItems={buildMenu(room)}
              onPrimary={(r) => { void handlePrimary(r) }}
              onAvatarClick={(r) => {
                if (r.recording || r.living) void startLivePreview(r)
              }}
            />
          ))}
        </div>
      )}

      <Modal
        open={!!editing}
        title={editing ? `编辑房间设置 · ${editing.name}` : '编辑房间设置'}
        okText="保存"
        cancelText="取消"
        confirmLoading={savingRemark}
        onOk={() => { void saveRoomSettings() }}
        onCancel={() => { if (!savingRemark) setEditing(null) }}
      >
        <div className="vm-rec-modal-tip">备注名只影响本 App 的显示。画质 / 分段 / 录制引擎选「跟随全局」即使用全局录播设置；这里只覆盖当前直播间。</div>
        <div className="vm-rec-form-row">
          <label>备注名</label>
          <Input
            value={remarkDraft}
            onChange={(e) => setRemarkDraft(e.target.value)}
            maxLength={40}
            placeholder={editing?.name || '备注名'}
            style={{ flex: 1 }}
          />
        </div>
        <div className="vm-rec-form-row">
          <label>画质</label>
          <Select
            aria-label="房间画质"
            value={qualityDraft}
            onChange={(v: string | number) => setQualityDraft(v)}
            options={qualityOptions}
            style={{ width: 220 }}
          />
        </div>
        <div className="vm-rec-form-row">
          <label>分段时长</label>
          <Select
            aria-label="房间分段时长"
            value={segmentDraft === null ? '' : segmentDraft}
            onChange={(v: string | number) => setSegmentDraft(v === '' ? null : Number(v))}
            options={segmentOptions}
            style={{ width: 220 }}
          />
        </div>
        <div className="vm-rec-form-row">
          <label>录制引擎</label>
          <Select
            value={recorderTypeDraft || undefined}
            onChange={(v) => setRecorderTypeDraft(v || '')}
            allowClear
            placeholder="跟随全局引擎"
            style={{ width: 190 }}
            options={[
              { value: 'auto', label: '自动（auto）' },
              { value: 'bililive', label: 'BililiveRecorder' },
              { value: 'ffmpeg', label: 'FFmpeg' },
              { value: 'mesio', label: 'Mesio' },
            ]}
          />
        </div>
      </Modal>
    </div>
  )
}

export default RoomsPanel
