import React from 'react'
import { FileTextOutlined } from '@ant-design/icons'
import { formatSize } from '../utils/format'

interface SubFileListProps {
  selectedFolder: FolderGroup | null
}

const SubFileList: React.FC<SubFileListProps> = React.memo(({ selectedFolder }) => {
  return (
    <section className="vm-glass-card vm-detail-card">
      <div className="vm-card-head">
        <div>
          <p className="vm-card-eyebrow">Session Detail</p>
          <h2 className="vm-card-title">场次详情</h2>
        </div>
        {selectedFolder && (
          <span className="vm-pill-badge">{selectedFolder.fileCount} 个片段</span>
        )}
      </div>

      {selectedFolder ? (
        <>
          <div className="vm-detail-hero">
            <span className="vm-date-chip">{selectedFolder.date}</span>
            <h3 className="vm-detail-hero-title">{selectedFolder.title}</h3>
            <div className="vm-detail-hero-meta">
              共 {selectedFolder.fileCount} 个片段 · 合计 {formatSize(selectedFolder.totalSize)}
            </div>
          </div>
          <div className="vm-file-list">
            {selectedFolder.files.map((file, index) => (
              <div className="vm-file-row" key={file.path}>
                <span className="vm-file-index">{String(index + 1).padStart(2, '0')}</span>
                <span className="vm-file-name" title={file.name}>{file.name}</span>
                <span className="vm-file-size">{formatSize(file.size)}</span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <div className="vm-detail-empty">
          <div className="vm-detail-empty-icon"><FileTextOutlined /></div>
          <div className="vm-detail-empty-title">选择一个直播场次</div>
          <div className="vm-detail-empty-text">点击左侧任意一行，查看它的分段清单与文件大小</div>
        </div>
      )}
    </section>
  )
})

SubFileList.displayName = 'SubFileList'

export default SubFileList