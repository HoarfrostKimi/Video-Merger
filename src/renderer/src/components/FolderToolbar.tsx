import React from 'react'
import {
  CloseOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  PlusOutlined,
  ScanOutlined,
  SyncOutlined
} from '@ant-design/icons'

interface FolderToolbarProps {
  inputFolders: string[]
  outputFolder: string
  scanning: boolean
  hiddenFolderCount?: number
  showHidden?: boolean
  onSelectInput: (index: number) => void
  onAddInput: () => void
  onRemoveInput: (index: number) => void
  onSelectOutput: () => void
  onScan: () => void
  onOpenInput?: (path: string) => void
  onOpenOutput?: () => void
  onToggleHidden?: () => void
}

const FolderToolbar: React.FC<FolderToolbarProps> = React.memo(({
  inputFolders,
  outputFolder,
  scanning,
  hiddenFolderCount = 0,
  showHidden,
  onSelectInput,
  onAddInput,
  onRemoveInput,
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
          <button type="button" className="vm-ghost-btn" onClick={onAddInput}>
            <PlusOutlined /> 添加目录
          </button>
          <button type="button" className="vm-primary-pill" onClick={onScan} disabled={scanning}>
            {scanning ? <SyncOutlined spin /> : <ScanOutlined />}
            {scanning ? '扫描中…' : '扫描视频'}
          </button>
        </div>
      </div>

      <div className="vm-input-list">
        <div className="vm-input-list-head">
          <span>输入目录 · 录制文件</span>
          <span className="vm-pill-badge">
            {inputFolders.length > 0 ? `同时扫描 ${inputFolders.length} 个文件夹` : '尚未添加目录'}
          </span>
        </div>

        {inputFolders.length === 0 ? (
          <div className="vm-path-tile is-empty">
            <span className="vm-path-icon is-input"><FolderOpenOutlined /></span>
            <div className="vm-path-body">
              <span className="vm-path-label">输入目录 · 录制文件</span>
              <span className="vm-path-value is-empty">尚未选择录制目录</span>
            </div>
            <div className="vm-path-actions">
              <button type="button" className="vm-mini-btn" onClick={() => onSelectInput(0)}>
                <FolderOpenOutlined /> 选择目录
              </button>
            </div>
          </div>
        ) : (
          inputFolders.map((folder, index) => (
            <div className="vm-path-tile" key={`${folder}-${index}`}>
              <span className="vm-path-icon is-input"><FolderOpenOutlined /></span>
              <div className="vm-path-body">
                <span className="vm-path-label">
                  输入目录 {index + 1}{index === 0 ? ' · 主目录' : ''}
                </span>
                <span className="vm-path-value" title={folder}>{folder}</span>
              </div>
              <div className="vm-path-actions">
                <button type="button" className="vm-mini-btn" onClick={() => onSelectInput(index)}>
                  <FolderOpenOutlined /> 更换
                </button>
                {onOpenInput && (
                  <button type="button" className="vm-mini-btn" onClick={() => onOpenInput(folder)}>
                    打开
                  </button>
                )}
                {inputFolders.length > 1 && (
                  <button
                    type="button"
                    className="vm-mini-btn is-remove"
                    onClick={() => onRemoveInput(index)}
                    title="从扫描列表移除"
                    aria-label={`移除输入目录 ${index + 1}`}
                  >
                    <CloseOutlined />
                  </button>
                )}
              </div>
            </div>
          ))
        )}
      </div>

      <div className="vm-path-grid">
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
    </section>
  )
})

FolderToolbar.displayName = 'FolderToolbar'

export default FolderToolbar