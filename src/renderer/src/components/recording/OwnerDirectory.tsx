// OwnerDirectory.tsx - 录像回放主播分类目录：头像、目录项与「全部主播」分组头（纯展示组件）
import {
  formatBytes,
  formatDateTime,
  formatRelative,
  PLATFORM_NAMES,
  type RecordingOwnerSummary,
  type RecordingVideo,
} from './recordingApi'

export function platformLabel(platform?: string): string {
  if (!platform) return '未知平台'
  return PLATFORM_NAMES[platform] || platform
}

interface OwnerDirAvatarProps {
  owner: string
  avatar?: string
}

export function OwnerDirAvatar({ owner, avatar }: OwnerDirAvatarProps): JSX.Element {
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
      <span>{owner.slice(0, 1).toUpperCase()}</span>
    </span>
  )
}

interface OwnerDirItemProps {
  entry: RecordingOwnerSummary
  active: boolean
  avatarUrl?: string
  onSelect: (owner: string) => void
}

export function OwnerDirItem({ entry, active, avatarUrl, onSelect }: OwnerDirItemProps): JSX.Element {
  return (
    <button
      type="button"
      className={`vm-rv-dir-item ${active ? 'is-active' : ''}`}
      onClick={() => onSelect(entry.owner)}
    >
      <OwnerDirAvatar owner={entry.owner} avatar={avatarUrl} />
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

interface OwnerGroupHeadProps {
  owner: string
  list: RecordingVideo[]
  summary?: RecordingOwnerSummary
  avatarUrl?: string
  onSelect: (owner: string) => void
}

export function OwnerGroupHead({ owner, list, summary, avatarUrl, onSelect }: OwnerGroupHeadProps): JSX.Element {
  return (
    <button
      type="button"
      className="vm-rv-group-head"
      onClick={() => onSelect(owner)}
      title="查看该主播的全部录像"
    >
      <OwnerDirAvatar owner={owner} avatar={avatarUrl} />
      <div className="vm-rv-group-head-main">
        <div className="vm-rv-group-head-title">
          <strong title={owner}>{owner}</strong>
          {summary?.recording && (
            <span className="vm-rv-dir-rec"><i className="vm-rec-dot is-blue" />录制中</span>
          )}
        </div>
        <div className="vm-rv-group-head-meta">
          <span>{list.length} 场</span>
          <span>·</span>
          <span>合计 {formatBytes(list.reduce((s, v) => s + (v.totalSize || 0), 0))}</span>
          {summary?.latest && (
            <>
              <span>·</span>
              <span>最近开录 {formatDateTime(summary.latest, true)}</span>
            </>
          )}
        </div>
      </div>
      <span className="vm-rv-group-head-action">查看全部 →</span>
    </button>
  )
}
