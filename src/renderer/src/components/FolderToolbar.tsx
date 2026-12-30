import React from 'react'
import {
  FolderOpenOutlined,
  FolderOutlined,
  ScanOutlined,
  SyncOutlined
} from '@ant-design/icons'

interface FolderToolbarProps {
  inputFolder: string
  outputFolder: string
  inputFolder2?: string
  scanning: boolean
  hiddenFolderCount?: number
  showHidden?: boolean
  onSelectInput: () => void
  onSelectOutput: () => void
  onScan: () => void
  onOpenInput?: () => void
  onOpenOutput?: () => void
  onToggleHidden?: () => void
}

const FolderToolbar: React.FC<FolderToolbarProps> = React.memo(({
  inputFolder,
  outputFolder,
  inputFolder2,
  scanning,
  hiddenFolderCount = 0,
  showHidden,
  onSelectInput,
  onSelectOutput,
  onScan,
  onOpenInput,
  onOpenOutput,
  onToggleHidden
}) => {
  return (
    <section className="vm-glass-card vm-folders-card">
      <div className="vm-card-head">
        <div>
          <p className="vm-card-eyebrow">Source & Destination</p>
          <h2 className="vm-card-title">路径与输出</h2>
        </div>
        <div className="vm-card-actions">
          {hiddenFolderCount > 0 && onToggleHidden && (
            <button type="button" className="vm-ghost-btn" onClick={onToggleHidden}>
              {showHidden ? '收起' : '查看'}已排除（{hiddenFolderCount}）
            </button>
          )}
          <button type="button" className="vm-primary-pill" onClick={onScan} disabled={scanning}>
            {scanning ? <SyncOutlined spin /> : <ScanOutlined />}
            {scanning ? '扫描中…' : '扫描视频'}
          </button>
        </div>
      </div>

      <div className="vm-path-grid">
        <div className="vm-path-tile">
          <span className="vm-path-icon is-input"><FolderOpenOutlined /></span>
          <div className="vm-path-body">
            <span className="vm-path-label">输入目录 · 录制文件</span>
            <span className={`vm-path-value ${!inputFolder ? 'is-empty' : ''}`} title={inputFolder || undefined}>
              {inputFolder || '尚未选择录制目录'}
            </span>
          </div>
          <div className="vm-path-actions">
            <button type="button" className="vm-mini-btn" onClick={onSelectInput}>
              <FolderOpenOutlined /> 更换
            </button>
            {onOpenInput && (
              <button type="button" className="vm-mini-btn" onClick={onOpenInput} disabled={!inputFolder}>
                打开
              </button>
            )}
          </div>
        </div>

        <div className="vm-path-tile">
          <span className="vm-path-icon is-output"><FolderOutlined /></span>
          <div className="vm-path-body">
            <span className="vm-path-label">输出目录 · 合并产物</span>
            <span className={`vm-path-value ${!outputFolder ? 'is-empty' : ''}`} title={outputFolder || undefined}>
              {outputFolder || '尚未选择输出目录'}
            </span>
          </div>
          <div className="vm-path-actions">
            <button type="button" className="vm-mini-btn" onClick={onSelectOutput}>
              <FolderOpenOutlined /> 更换
            </button>
            {onOpenOutput && (
              <button type="button" className="vm-mini-btn" onClick={onOpenOutput} disabled={!outputFolder}>
                打开
              </button>
            )}
          </div>
        </div>
      </div>

      {inputFolder2 && (
        <div className="vm-extra-path">
          <span>额外扫描目录</span>
          <code title={inputFolder2}>{inputFolder2}</code>
        </div>
      )}
    </section>
  )
})

FolderToolbar.displayName = 'FolderToolbar'

export default FolderToolbar