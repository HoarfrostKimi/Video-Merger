// RoomCard.tsx - 直播间卡片（头像、标题、状态徽标、主操作按钮、下拉菜单与录制指标条）
import { Button, Dropdown } from 'antd'
import type { MenuProps } from 'antd'
import {
  EllipsisOutlined,
  EyeOutlined,
  PlayCircleOutlined,
  WifiOutlined,
} from '@ant-design/icons'
import { formatDateTime, formatDuration, formatRelative, type RecordingRoom } from './recordingApi'

export interface RoomPrimaryAction {
  act: 'preview' | 'start' | 'toggle'
  label: string
  icon: JSX.Element
}

export function roomPrimary(room: RecordingRoom): RoomPrimaryAction {
  if (room.recording) return { act: 'preview', label: '看直播', icon: <EyeOutlined /> }
  if (room.living) return { act: 'start', label: '开始录制', icon: <PlayCircleOutlined /> }
  if (room.autoCheck) return { act: 'start', label: '手动录制', icon: <PlayCircleOutlined /> }
  return { act: 'toggle', label: '开启监控', icon: <WifiOutlined /> }
}

interface RoomCardProps {
  room: RecordingRoom
  now: number
  busy: boolean
  previewing: boolean
  menuItems: MenuProps['items']
  onPrimary: (room: RecordingRoom) => void
  onAvatarClick: (room: RecordingRoom) => void
}

function RoomCard({ room, now, busy, previewing, menuItems, onPrimary, onAvatarClick }: RoomCardProps): JSX.Element {
  const primary = roomPrimary(room)
  const name = room.name || room.owner || room.channelId || '未命名直播间'
  const initial = name.slice(0, 1).toUpperCase()
  const liveSec = room.living && room.liveStartMs ? Math.max(0, Math.round((now - room.liveStartMs) / 1000)) : null

  return (
    <article
      className={`vm-rec-room ${room.recording ? 'is-recording' : ''} ${room.living ? 'is-living' : ''} ${previewing ? 'is-previewing' : ''}`}
    >
      <div className="vm-rec-room-head">
        <button
          type="button"
          className="vm-rec-avatar"
          title={room.living || room.recording ? '点击在页面内预览' : name}
          onClick={() => onAvatarClick(room)}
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
          loading={busy}
          onClick={() => onPrimary(room)}
        >
          {primary.label}
        </Button>
        <Dropdown menu={{ items: menuItems }} trigger={['click']} placement="bottomRight">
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
        {previewing && <span className="vm-rec-preview-tag"><i className="vm-rec-dot is-blue" />页内预览中</span>}
      </div>
    </article>
  )
}

export default RoomCard
