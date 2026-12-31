// VideoCard.tsx - 录像回放卡片（缩略图、合并成品/录制中标记、时长与标题元信息）
import { PlayCircleFilled, VideoCameraOutlined } from '@ant-design/icons'
import { formatBytes, formatDateTime, formatDuration, type RecordingVideo } from './recordingApi'

interface VideoCardProps {
  video: RecordingVideo
  active: boolean
  thumbUrl: string
  onOpen: (video: RecordingVideo) => void
}

function VideoCard({ video, active, thumbUrl, onOpen }: VideoCardProps): JSX.Element {
  return (
    <button
      type="button"
      className={`vm-rec-video-card ${active ? 'is-active' : ''} ${video.recording ? 'is-recording' : ''}`}
      onClick={() => onOpen(video)}
    >
      <div className="vm-rec-video-thumb">
        <img
          src={thumbUrl}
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

export default VideoCard
