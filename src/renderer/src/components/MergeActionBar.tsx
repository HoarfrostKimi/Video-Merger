import React, { useMemo } from 'react'
import { FolderOpenOutlined, MergeCellsOutlined, ClearOutlined, StopOutlined } from '@ant-design/icons'
import { formatPercent, formatSize, formatTime } from '../utils/format'

interface MergeActionBarProps {
  processing: boolean
  progress: number
  statusText: string
  elapsedSeconds: number
  batchProgress: Record<string, number>
  folders: FolderGroup[]
  selectedRowKeys: React.Key[]
  onMerge: () => void
  onCancelMerge?: () => void
  onOpenDirectory: () => void
  onOpenOutputDirectory?: () => void
  onOpenCleanup: () => void
}

const MergeActionBar: React.FC<MergeActionBarProps> = React.memo(({
  processing,
  progress,
  statusText,
  elapsedSeconds,
  folders,
  selectedRowKeys,
  onMerge,
  onCancelMerge,
  onOpenDirectory,
  onOpenOutputDirectory,
  onOpenCleanup
}) => {
  const selectedStats = useMemo(() => {
    const chosen = folders.filter((f) => selectedRowKeys.includes(f.key))
    return {
      groups: chosen.length,
      segments: chosen.reduce((s, f) => s + f.fileCount, 0),
      bytes: chosen.reduce((s, f) => s + f.totalSize, 0)
    }
  }, [folders, selectedRowKeys])

  const etaText = useMemo(() => {
    if (!processing || progress < 2 || progress >= 99.5) return ''
    const remain = Math.max(0, Math.round(elapsedSeconds * ((100 - progress) / progress)))
    return ` · 预计剩余 ~${formatTime(remain)}`
  }, [processing, progress, elapsedSeconds])

  const safeProgress = Math.max(0, Math.min(100, progress))

  return (
    <div className="vm-dock-wrap">
      <div className={`vm-dock ${processing ? 'is-processing' : ''}`}>
        <div className="vm-dock-status">
          <span className={`vm-dock-dot ${processing ? 'is-busy' : ''}`} />
          <div className="vm-dock-text">
            <strong>
              {processing
                ? `${statusText || '正在合并...'} ${formatPercent(progress)}%`
                : folders.length > 0
                  ? selectedStats.groups > 0
                    ? `已选 ${selectedStats.groups} 组 · ${selectedStats.segments} 段`
                    : `当前 ${folders.length} 场待合并`
                  : '暂无待合并分组'}
            </strong>
            <span>
              {processing
                ? `已用时 ${formatTime(elapsedSeconds)}${etaText}`
                : folders.length > 0
                  ? `待合并资源 ${formatSize(selectedStats.bytes)} · 已选 ${selectedStats.groups} 组`
                  : '可打开目录检查或清理旧文件'}
            </span>
          </div>
        </div>

        <div className="vm-dock-actions">
          <button type="button" className="vm-dock-btn" onClick={onOpenDirectory} title="打开输入目录">
            <FolderOpenOutlined />
            <span>输入</span>
          </button>
          {onOpenOutputDirectory && (
            <button type="button" className="vm-dock-btn" onClick={onOpenOutputDirectory} title="打开输出目录">
              <FolderOpenOutlined />
              <span>输出</span>
            </button>
          )}
          <button type="button" className="vm-dock-btn" onClick={onOpenCleanup} title="清理文件">
            <ClearOutlined />
            <span>清理</span>
          </button>
          <span className="vm-dock-divider" aria-hidden="true" />
          {processing && onCancelMerge && (
            <button type="button" className="vm-dock-btn is-danger" onClick={onCancelMerge} title="取消合并">
              <StopOutlined />
              <span>取消合并</span>
            </button>
          )}
          <button
            type="button"
            className="vm-dock-primary"
            onClick={onMerge}
            disabled={processing || selectedRowKeys.length === 0}
            title={selectedRowKeys.length > 0 ? `一键合并选中 ${selectedRowKeys.length} 组` : '请先勾选场次'}
          >
            <MergeCellsOutlined />
            <span>{selectedRowKeys.length > 0 ? `合并 ${selectedRowKeys.length} 组` : '一键合并'}</span>
          </button>
        </div>

        {processing && (
          <div className="vm-dock-progress" aria-hidden="true">
            <div className="vm-dock-progress-fill" style={{ width: `${safeProgress}%` }} />
          </div>
        )}
      </div>
    </div>
  )
})

MergeActionBar.displayName = 'MergeActionBar'

export default MergeActionBar