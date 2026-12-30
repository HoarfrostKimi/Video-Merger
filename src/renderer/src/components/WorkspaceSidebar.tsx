import React from 'react'
import {
  AppstoreOutlined,
  BulbFilled,
  BulbOutlined,
  ClearOutlined,
  CloudUploadOutlined,
  SettingOutlined
} from '@ant-design/icons'

interface WorkspaceSidebarProps {
  darkMode: boolean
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
        <svg className="vm-brand-mark" viewBox="0 0 42 42" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
          <defs>
            <linearGradient id="vmBrandGrad" x1="0" y1="0" x2="42" y2="42" gradientUnits="userSpaceOnUse">
              <stop stopColor="#64D2FF" />
              <stop offset="0.55" stopColor="#0A84FF" />
              <stop offset="1" stopColor="#5E5CE6" />
            </linearGradient>
          </defs>
          <rect width="42" height="42" rx="13" fill="url(#vmBrandGrad)" />
          <rect x="10.5" y="11.5" width="12" height="19" rx="5" stroke="white" strokeWidth="2.2" opacity="0.92" />
          <rect x="19.5" y="11.5" width="12" height="19" rx="5" stroke="white" strokeWidth="2.2" opacity="0.92" />
          <circle cx="21" cy="21" r="2.2" fill="white" />
        </svg>
        <div className="vm-brand-copy">
          <div className="vm-brand-name">视频合并</div>
          <div className="vm-brand-sub">Aurora Workspace</div>
        </div>
      </div>

      <nav className="vm-nav" aria-label="主导航">
        <button type="button" className="vm-nav-item is-active" aria-current="page">
          <AppstoreOutlined />
          <span className="vm-nav-label">工作台</span>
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