import React from 'react'
import { UndoOutlined } from '@ant-design/icons'
import { formatSize } from '../utils/format'

interface HiddenFoldersPanelProps {
  hiddenFolders: FolderGroup[]
  onRestoreOne: (key: string) => void
  onRestoreAll: () => void
}

const HiddenFoldersPanel: React.FC<HiddenFoldersPanelProps> = React.memo(({
  hiddenFolders,
  onRestoreOne,
  onRestoreAll
}) => {
  return (
    <section className="vm-glass-card vm-hidden-card">
      <div className="vm-card-head">
        <div>
          <p className="vm-card-eyebrow">Excluded</p>
          <div className="vm-card-title-row">
            <h2 className="vm-card-title">已排除的分组</h2>
            <span className="vm-pill-badge">{hiddenFolders.length} 个</span>
          </div>
        </div>
        <div className="vm-card-actions">
          <button type="button" className="vm-ghost-btn" onClick={onRestoreAll}>
            <UndoOutlined /> 全部恢复
          </button>
        </div>
      </div>

      <div className="vm-hidden-list">
        {hiddenFolders.map((folder) => (
          <div className="vm-hidden-row" key={folder.key}>
            <span className="vm-date-chip">{folder.date}</span>
            <div className="vm-hidden-main">
              <span className="vm-hidden-name" title={folder.folderName}>{folder.folderName}</span>
              <span className="vm-hidden-meta">{folder.fileCount} 个片段 · {formatSize(folder.totalSize)}</span>
            </div>
            <button type="button" className="vm-mini-btn" onClick={() => onRestoreOne(folder.key)}>
              <UndoOutlined /> 恢复
            </button>
          </div>
        ))}
      </div>
    </section>
  )
})

HiddenFoldersPanel.displayName = 'HiddenFoldersPanel'

export default HiddenFoldersPanel