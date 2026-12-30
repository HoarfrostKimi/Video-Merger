import React, { useState } from 'react'
import { Modal } from 'antd'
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
  const [scopeOpen, setScopeOpen] = useState(false)

  const triggerTitle = [
    ...inputFolders.map((p, i) => `输入 ${i + 1}: ${p}`),
    outputFolder ? `输出: ${outputFolder}` : ''
  ].filter(Boolean).join('\n')

  const panel = (
    <div className="vm-path-panel">
      <div className="vm-path-panel-head">
        <div>
          <p className="vm-card-eyebrow">Scan Scope</p>
          <div className="vm-path-panel-title-row">
            <h3 className="vm-path-panel-title">扫描范围</h3>
            <span className="vm-pill-badge">
              {inputFolders.length > 0 ? `${inputFolders.length} 个输入目录` : '尚未设置'}
            </span>
          </div>
        </div>
        <div className="vm-path-panel-tools">
          <button type="button" className="vm-mini-btn vm-panel-add" onClick={onAddInput}>
            <PlusOutlined /> 添加目录
          </button>
          <button
            type="button"
            className="vm-panel-close"
            onClick={() => setScopeOpen(false)}
            aria-label="关闭扫描范围"
            title="关闭"
          >
            <CloseOutlined />
          </button>
        </div>
      </div>

      <div className="vm-path-panel-label">
        <span>输入目录 · 录制文件</span>
        {inputFolders.length > 1 && <span className="vm-path-panel-note">同时扫描全部目录</span>}
      </div>

      <div className="vm-input-list">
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

      <div className="vm-path-panel-divider" />

      <div className="vm-path-panel-label"><span>输出目录 · 合并产物</span></div>
      <div className="vm-path-grid">
        <div className="vm-path-tile">
          <span className="vm-path-icon is-output"><FolderOutlined /></span>
          <div className="vm-path-body">
            <span className="vm-path-label">合并完成的视频保存在这里</span>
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

      <div className="vm-path-panel-foot">
        <span className="vm-path-panel-hint">路径不常改，设好一次即可；平时直接点「扫描视频」。</span>
        <div className="vm-path-panel-foot-actions">
          {hiddenFolderCount > 0 && onToggleHidden && (
            <button type="button" className="vm-path-panel-link" onClick={onToggleHidden}>
              {showHidden ? '收起已排除' : `查看已排除（${hiddenFolderCount}）`}
            </button>
          )}
          <button
            type="button"
            className="vm-primary-pill vm-panel-scan"
            onClick={() => {
              setScopeOpen(false)
              onScan()
            }}
            disabled={scanning}
          >
            {scanning ? <SyncOutlined spin /> : <ScanOutlined />}
            {scanning ? '扫描中…' : '扫描视频'}
          </button>
        </div>
      </div>
    </div>
  )

  return (
    <div className="vm-scope-actions">
      <button
        type="button"
        className="vm-scope-trigger"
        title={triggerTitle || undefined}
        onClick={() => setScopeOpen(true)}
      >
        <FolderOpenOutlined />
        <span>{inputFolders.length > 0 ? `${inputFolders.length} 个目录` : '选择目录'}</span>
      </button>
      <button type="button" className="vm-primary-pill vm-scope-scan" onClick={onScan} disabled={scanning}>
        {scanning ? <SyncOutlined spin /> : <ScanOutlined />}
        {scanning ? '扫描中…' : '扫描视频'}
      </button>
      <Modal
        open={scopeOpen}
        onCancel={() => setScopeOpen(false)}
        footer={null}
        closable={false}
        centered
        width={460}
        className="vm-scope-modal"
        wrapClassName="vm-scope-modal-wrap"
        destroyOnClose
      >
        {panel}
      </Modal>
    </div>
  )
})

FolderToolbar.displayName = 'FolderToolbar'

export default FolderToolbar