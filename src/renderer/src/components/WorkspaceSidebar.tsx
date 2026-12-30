import React from 'react'
import {
  AppstoreOutlined,
  BulbFilled,
  BulbOutlined,
  ClearOutlined,
  CloudUploadOutlined,
  SettingOutlined,
  VideoCameraOutlined
} from '@ant-design/icons'
import appIcon from '../../../../resources/icon.png'

interface WorkspaceSidebarProps {
  darkMode: boolean
  activeView: 'merge' | 'recording'
  onSelectView: (view: 'merge' | 'recording') => void
  onToggleDarkMode: (value: boolean) => void
  ffmpegReady: boolean | null
  onRefreshFfmpeg: () => void
  mergedCount: number
  controlEnabled?: boolean
  onOpenUpload: () => void
  onOpenCleanup: () => void
  onOpenSettings: () => void
}

const WorkspaceSidebar: React.FC<WorkspaceSidebarProps> = React.memo(({
  darkMode,
  activeView,
  onSelectView,
  onToggleDarkMode,
  ffmpegReady,
  onRefreshFfmpeg,
  mergedCount,
  controlEnabled = false,
  onOpenUpload,
  onOpenCleanup,
  onOpenSettings
}) => {
  const ffmpegLabel = ffmpegReady === null ? 'FFmpeg 检测中' : ffmpegReady ? 'FFmpeg 就绪' : 'FFmpeg 不可用'
  const ffmpegDot = ffmpegReady === null ? 'is-pending' : ffmpegReady ? 'is-ready' : 'is-error'

  return (
    <aside className="vm-sidebar">
      <div className="vm-brand">
        <img className="vm-brand-mark" src={appIcon} alt="视频合并" draggable={false} />
        <div className="vm-brand-copy">
          <div className="vm-brand-name">视频合并</div>
          <div className="vm-brand-sub">Aurora Workspace</div>
        </div>
      </div>

      <nav className="vm-nav" aria-label="主导航">
        <button
          type="button"
          className={`vm-nav-item ${activeView === 'merge' ? 'is-active' : ''}`}
          aria-current={activeView === 'merge' ? 'page' : undefined}
          onClick={() => onSelectView('merge')}
        >
          <AppstoreOutlined />
          <span className="vm-nav-label">工作台</span>
        </button>
        <button
          type="button"
          className={`vm-nav-item ${activeView === 'recording' ? 'is-active' : ''}`}
          aria-current={activeView === 'recording' ? 'page' : undefined}
          onClick={() => onSelectView('recording')}
        >
          <VideoCameraOutlined />
          <span className="vm-nav-label">录播</span>
        </button>
        <button type="button" className="vm-nav-item" onClick={onOpenUpload}>
          <CloudUploadOutlined />
          <span className="vm-nav-label">已合并</span>
          {mergedCount > 0 && <span className="vm-nav-count">{mergedCount}</span>}
        </button>
        <button type="button" className="vm-nav-item" onClick={onOpenCleanup}>
          <ClearOutlined />
          <span className="vm-nav-label">清理</span>
        </button>
        <button type="button" className="vm-nav-item" onClick={onOpenSettings}>
          <SettingOutlined />
          <span className="vm-nav-label">设置</span>
        </button>
      </nav>

      <div className="vm-nav-spacer" />

      <div className="vm-side-card">
        <div className="vm-side-label">System</div>
        <button
          type="button"
          className={`vm-status-row ${ffmpegReady === false ? 'is-clickable' : ''}`}
          onClick={() => { if (ffmpegReady === false) onRefreshFfmpeg() }}
          title={ffmpegReady === false ? 'FFmpeg 不可用，点击重新检测' : '真实探测 ffmpeg 可执行文件状态'}
        >
          <span className={`vm-status-dot ${ffmpegDot}`} />
          <span>{ffmpegLabel}</span>
          {ffmpegReady === false && <span className="vm-status-hint">重试</span>}
        </button>
        <div className="vm-status-row">
          <span className={`vm-status-dot ${controlEnabled ? 'is-ready' : 'is-pending'}`} />
          <span>手机控制 {controlEnabled ? '已开启' : '未开启'}</span>
        </div>
      </div>

      <button
        type="button"
        className={`vm-theme-btn ${darkMode ? 'is-dark' : ''}`}
        onClick={() => onToggleDarkMode(!darkMode)}
        title={darkMode ? '切换到浅色模式' : '切换到深色模式'}
        aria-label={darkMode ? '切换到浅色模式' : '切换到深色模式'}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          {darkMode ? <BulbFilled style={{ color: '#FFD60A' }} /> : <BulbOutlined />}
          <span>{darkMode ? '深色外观' : '浅色外观'}</span>
        </span>
        <span className="vm-theme-track" aria-hidden="true">
          <span className="vm-theme-thumb" />
        </span>
      </button>
    </aside>
  )
})

WorkspaceSidebar.displayName = 'WorkspaceSidebar'

export default WorkspaceSidebar