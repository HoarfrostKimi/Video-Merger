import React, { useMemo } from 'react'
import { Button, Card, Progress, Space, Typography } from 'antd'
import { FolderOpenOutlined, MergeCellsOutlined, ClearOutlined, StopOutlined } from '@ant-design/icons'
import { formatPercent, formatSize, formatTime } from '../utils/format'

const { Text } = Typography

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
  batchProgress,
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

  return (
    <Card size="small" style={{ borderRadius: 10, marginTop: 0 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
        <Text style={{ fontSize: 13, lineHeight: 1.6 }}>
          {processing
            ? `${statusText || '正在合并...'}  ${formatPercent(progress)}% · 已用时 ${formatTime(elapsedSeconds)}${etaText}`
            : folders.length > 0
              ? `当前 ${folders.length} 组待合并 · 已选 ${selectedStats.groups} 组 / ${selectedStats.segments} 段 / ${formatSize(selectedStats.bytes)}`
              : `当前暂无待合并分组（可打开目录检查或清理文件）${selectedStats.groups > 0 ? ` · 已选 ${selectedStats.groups} 组` : ''}`}
        </Text>
        <Space wrap>
          <Button icon={<FolderOpenOutlined />} onClick={onOpenDirectory} style={{ fontSize: 13 }}>
            输入目录
          </Button>
          {onOpenOutputDirectory && (
            <Button icon={<FolderOpenOutlined />} onClick={onOpenOutputDirectory} style={{ fontSize: 13 }}>
              输出目录
            </Button>
          )}
          <Button icon={<ClearOutlined />} onClick={onOpenCleanup} style={{ fontSize: 13 }}>
            清理文件
          </Button>
          {processing && onCancelMerge && (
            <Button danger icon={<StopOutlined />} onClick={onCancelMerge}>
              取消合并
            </Button>
          )}
          <Button
            type="primary"
            icon={<MergeCellsOutlined />}
            onClick={() => onMerge()}
            loading={processing}
            disabled={selectedRowKeys.length === 0}
            size="large"
            style={{ fontSize: 14, paddingLeft: 20, paddingRight: 20 }}
          >
            {selectedRowKeys.length > 0 ? `一键合并选中视频（${selectedRowKeys.length}个分组）` : '一键合并选中视频'}
          </Button>
        </Space>
      </div>
      {processing && (
        <div style={{ marginTop: 16 }}>
          <Progress
            percent={parseFloat(progress.toFixed(1))}
            status="active"
            strokeColor="var(--color-primary)"
            format={() => `${formatPercent(progress)}%`}
          />
          {Object.keys(batchProgress).length > 0 && (
            <div style={{ marginTop: 12 }}>
              {selectedRowKeys.map((key) => {
                const keyStr = String(key)
                const folder = folders.find((f) => f.key === keyStr)
                if (!folder) return null
                const taskProgress = batchProgress[keyStr]
                if (taskProgress === undefined) return null
                const status = taskProgress === 100 ? 'success' : taskProgress === -1 ? 'exception' : 'active'
                const percent = taskProgress === -1 ? 0 : taskProgress
                return (
                  <div key={key} style={{ marginBottom: 8 }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>{folder.folderName}</Text>
                    <Progress
                      percent={parseFloat(percent.toFixed(1))}
                      status={status}
                      size="small"
                      format={() => taskProgress === -1 ? '失败' : `${formatPercent(percent)}%`}
                    />
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </Card>
  )
})

MergeActionBar.displayName = 'MergeActionBar'

export default MergeActionBar
