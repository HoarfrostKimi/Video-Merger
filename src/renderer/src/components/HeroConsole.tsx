import React, { useMemo } from 'react'
import { PauseCircleOutlined } from '@ant-design/icons'
import { formatPercent, formatSize, formatTime } from '../utils/format'

interface HeroConsoleProps {
  folders: FolderGroup[]
  selectedRowKeys: React.Key[]
  batchProgress: Record<string, number>
  processing: boolean
  progress: number
  statusText: string
  elapsedSeconds: number
  onMerge: () => void
  onCancelMerge: () => void
}

const HeroConsole: React.FC<HeroConsoleProps> = React.memo(({
  folders,
  selectedRowKeys,
  batchProgress,
  processing,
  progress,
  statusText,
  elapsedSeconds,
  onMerge,
  onCancelMerge
}) => {
  const stats = useMemo(() => {
    const selectedSet = new Set(selectedRowKeys.map(String))
    const selectedFolders = folders.filter((f) => selectedSet.has(f.key))
    return {
      totalFiles: folders.reduce((sum, f) => sum + f.fileCount, 0),
      totalBytes: folders.reduce((sum, f) => sum + f.totalSize, 0),
      selectedCount: selectedFolders.length,
      selectedFiles: selectedFolders.reduce((sum, f) => sum + f.fileCount, 0),
      selectedBytes: selectedFolders.reduce((sum, f) => sum + f.totalSize, 0)
    }
  }, [folders, selectedRowKeys])

  const taskEntries = useMemo(() => {
    if (!processing) return []
    return Object.entries(batchProgress)
      .map(([key, value]) => ({ key, value, folder: folders.find((f) => f.key === key) }))
      .filter((item) => !!item.folder)
      .slice(0, 4)
  }, [batchProgress, folders, processing])

  const safeProgress = Math.max(0, Math.min(100, progress))
  const orbStyle = { '--vm-progress': safeProgress } as React.CSSProperties

  const titleText = processing ? '正在合并中' : folders.length > 0 ? `待合并 ${folders.length} 场` : '一切就绪'
  const subText = processing
    ? `${statusText || '正在处理合并任务'} · 已用时 ${formatTime(elapsedSeconds)}`
    : folders.length > 0
      ? stats.selectedCount > 0
        ? `已选中 ${stats.selectedCount} 场（${stats.selectedFiles} 个片段，${formatSize(stats.selectedBytes)}），点击右侧聚变核心开始无损合并。`
        : '从左侧场次列表中勾选要合并的直播场次，聚变核心会在这里亮起。'
      : '选择录制目录并扫描，新的直播场次会自动出现在工作台。'

  return (
    <section className="vm-hero" aria-label="合并主控台">
      <div className="vm-hero-copy">
        <div className="vm-eyebrow">
          <span className="vm-live-dot" />
          Merge Console · 本地无损合并
        </div>
        <h1 className="vm-hero-title">
          {processing ? (
            titleText
          ) : folders.length > 0 ? (
            <>
              待合并 <span className="vm-hero-num">{folders.length}</span> 场
            </>
          ) : (
            titleText
          )}
        </h1>
        <p className="vm-hero-sub">{subText}</p>

        <div className="vm-metrics">
          <div className="vm-metric">
            <span>待合并场次</span>
            <strong>{folders.length}</strong>
          </div>
          <div className="vm-metric">
            <span>总片段</span>
            <strong>{stats.totalFiles}</strong>
          </div>
          <div className="vm-metric">
            <span>总容量</span>
            <strong>{formatSize(stats.totalBytes)}</strong>
          </div>
          <div className="vm-metric">
            <span>已选场次</span>
            <strong>{stats.selectedCount}</strong>
          </div>
        </div>

        {taskEntries.length > 0 && (
          <div className="vm-task-strip" aria-label="并行任务进度">
            {taskEntries.map(({ key, value, folder }) => {
              const failed = value === -1
              const percent = failed ? 100 : Math.max(0, Math.min(100, value))
              return (
                <div className="vm-task-chip" key={key}>
                  <div className="vm-task-chip-head">
                    <span className="vm-task-chip-name" title={folder?.folderName}>{folder?.folderName}</span>
                    <strong>{failed ? '失败' : `${formatPercent(value)}%`}</strong>
                  </div>
                  <div className="vm-task-bar">
                    <div
                      className={`vm-task-bar-fill ${failed ? 'is-failed' : ''}`}
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <div className="vm-orb-stage">
        <div className="vm-orb-halo" aria-hidden="true" />
        <button
          type="button"
          className={`vm-orb ${processing ? 'is-processing' : ''}`}
          style={orbStyle}
          onClick={onMerge}
          disabled={processing || stats.selectedCount === 0}
          aria-label={processing ? '正在合并' : '开始合并'}
          title={
            processing
              ? `${statusText || '正在合并'} ${formatPercent(progress)}%`
              : stats.selectedCount > 0
                ? `合并选中的 ${stats.selectedCount} 场`
                : '请先在左侧勾选要合并的场次'
          }
        >
          <span className="vm-orb-ring" aria-hidden="true" />
          <span className="vm-orb-core">
            {processing ? (
              <>
                <span className="vm-orb-value">{formatPercent(progress)}%</span>
                <span className="vm-orb-label">正在合并</span>
              </>
            ) : (
              <>
                <span className="vm-orb-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none">
                    <path d="M12 2.8c.55 3.9 2.55 6.15 6.4 7.15-3.85 1-5.85 3.25-6.4 7.15-.55-3.9-2.55-6.15-6.4-7.15C9.45 8.95 11.45 6.7 12 2.8Z" fill="currentColor" />
                    <circle cx="19" cy="5" r="1.4" fill="currentColor" opacity="0.85" />
                  </svg>
                </span>
                <span className="vm-orb-label">{stats.selectedCount > 0 ? '开始合并' : '等待选择'}</span>
                <span className="vm-orb-hint">{stats.selectedCount > 0 ? `已选 ${stats.selectedCount} 场` : '先勾选场次'}</span>
              </>
            )}
          </span>
        </button>
        {processing && (
          <button type="button" className="vm-orb-cancel" onClick={onCancelMerge}>
            <PauseCircleOutlined style={{ marginRight: 6 }} />
            取消合并
          </button>
        )}
      </div>
    </section>
  )
})

HeroConsole.displayName = 'HeroConsole'

export default HeroConsole