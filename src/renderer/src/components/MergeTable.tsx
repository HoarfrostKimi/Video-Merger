import React, { useMemo, useState } from 'react'
import { Input, Select, Table } from 'antd'
import { ClearOutlined, EyeInvisibleOutlined, EyeOutlined, SearchOutlined } from '@ant-design/icons'
import type { ColumnsType } from 'antd/es/table'
import { formatSize } from '../utils/format'
import { filterByTitleOrDate } from '../../../shared/groupFilter'

interface MergeTableProps {
  folders: FolderGroup[]
  selectedRowKeys: React.Key[]
  selectedFolderKey?: string | null
  onSelectAll: (keys: React.Key[]) => void
  onClearSelection: () => void
  onHideSelected: () => void
  hiddenFolderCount: number
  showHidden: boolean
  onToggleHidden: () => void
  onRowClick: (record: FolderGroup) => void
  onSelectionChange: (keys: React.Key[]) => void
  genMergeFileName: (folder: FolderGroup) => string
  headerActions?: React.ReactNode
}

export const filterMergeFolders = filterByTitleOrDate

const SORT_OPTIONS = [
  { value: 'time:desc', label: '直播时间 ↓' },
  { value: 'time:asc', label: '直播时间 ↑' },
  { value: 'date:desc', label: '日期 ↓' },
  { value: 'date:asc', label: '日期 ↑' },
  { value: 'title:asc', label: '标题 A-Z' },
  { value: 'title:desc', label: '标题 Z-A' },
  { value: 'fileCount:desc', label: '片段数 ↓' },
  { value: 'totalSize:desc', label: '大小 ↓' }
]
const SORT_STORAGE_KEY = 'vm_merge_sort_by'

const MergeTable: React.FC<MergeTableProps> = React.memo(({
  folders,
  selectedRowKeys,
  selectedFolderKey = null,
  onSelectAll,
  onClearSelection,
  onHideSelected,
  hiddenFolderCount,
  showHidden,
  onToggleHidden,
  onRowClick,
  onSelectionChange,
  genMergeFileName,
  headerActions
}) => {
  const [searchText, setSearchText] = useState('')
  const [sortBy, setSortBy] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(SORT_STORAGE_KEY) || ''
      return SORT_OPTIONS.some((o) => o.value === saved) ? saved : 'time:desc'
    } catch {
      return 'time:desc'
    }
  })

  const filteredFolders = useMemo(() => {
    const list = filterMergeFolders(folders, searchText)
    const [field, order] = sortBy.split(':')
    return [...list].sort((a, b) => {
      let cmp = 0
      if (field === 'time') cmp = (a.startTimestamp ?? 0) - (b.startTimestamp ?? 0)
      else if (field === 'date') cmp = a.date.localeCompare(b.date)
      else if (field === 'title') cmp = a.title.localeCompare(b.title)
      else if (field === 'fileCount') cmp = a.fileCount - b.fileCount
      else if (field === 'totalSize') cmp = a.totalSize - b.totalSize
      return order === 'desc' ? -cmp : cmp
    })
  }, [folders, searchText, sortBy])

  const allFilteredSelected =
    filteredFolders.length > 0 && filteredFolders.every((f) => selectedRowKeys.includes(f.key))

  const handleSearchChange = (next: string): void => {
    setSearchText(next)
    // 搜索变化时剔除筛选外的残留勾选，防止误合并/误排除看不见的项
    const visibleKeys = new Set(filterMergeFolders(folders, next).map((f) => f.key))
    const pruned = selectedRowKeys.filter((k) => visibleKeys.has(String(k)))
    if (pruned.length !== selectedRowKeys.length) onSelectionChange(pruned)
  }

  const totalSegments = useMemo(() => folders.reduce((s, f) => s + f.fileCount, 0), [folders])

  const columns = useMemo<ColumnsType<FolderGroup>>(() => [
    {
      title: '日期',
      dataIndex: 'date',
      key: 'date',
      width: 112,
      render: (date: string) => <span className="vm-date-chip">{date}</span>
    },
    {
      title: '标题',
      dataIndex: 'title',
      key: 'title',
      ellipsis: true,
      render: (title: string) => <span className="vm-session-title" title={title}>{title}</span>
    },
    {
      title: '片段',
      dataIndex: 'fileCount',
      key: 'fileCount',
      width: 76,
      align: 'center',
      render: (count: number) => <span className="vm-count-pill">{count}</span>
    },
    {
      title: '类型',
      dataIndex: 'folderName',
      key: 'type',
      width: 96,
      align: 'center',
      render: () => <span className="vm-type-pill">原始视频</span>
    },
    {
      title: '大小',
      dataIndex: 'totalSize',
      key: 'totalSize',
      width: 104,
      align: 'right',
      render: (size: number) => <span className="vm-size-text">{formatSize(size)}</span>
    },
    {
      title: '输出文件',
      dataIndex: 'key',
      key: 'output',
      ellipsis: true,
      render: (_: string, record: FolderGroup) => (
        <span className="vm-output-name" title={`${genMergeFileName(record)}.mp4`}>{genMergeFileName(record)}.mp4</span>
      )
    }
  ], [genMergeFileName])

  return (
    <section className="vm-glass-card vm-table-card">
      <div className="vm-card-head">
        <div>
          <p className="vm-card-eyebrow">Session Queue</p>
          <div className="vm-card-title-row">
            <h2 className="vm-card-title">待合并场次</h2>
            <span className="vm-pill-badge">发现 {folders.length} 组 · {totalSegments} 个片段</span>
          </div>
        </div>
        {headerActions ? <div className="vm-card-actions vm-table-head-actions">{headerActions}</div> : null}
      </div>

      <div className="vm-table-toolbar">
        <div className="vm-search-box">
          <SearchOutlined />
          <Input
            placeholder="搜索标题或日期…"
            value={searchText}
            onChange={(e) => handleSearchChange(e.target.value)}
            allowClear
            variant="borderless"
          />
        </div>
        <div className="vm-toolbar-actions">
          <Select
            className="vm-sort-select"
            value={sortBy}
            onChange={(v) => {
              setSortBy(v)
              try { localStorage.setItem(SORT_STORAGE_KEY, v) } catch { /* ignore */ }
            }}
            options={SORT_OPTIONS}
            popupMatchSelectWidth={false}
          />
          <button
            type="button"
            className="vm-ghost-btn"
            onClick={() => onSelectAll(allFilteredSelected ? [] : filteredFolders.map((f) => f.key))}
          >
            {allFilteredSelected ? '取消全选' : (searchText.trim() ? '全选当前筛选' : '全选')}
          </button>
          <button type="button" className="vm-ghost-btn" onClick={onClearSelection}>
            <ClearOutlined /> 清空
          </button>
          <button
            type="button"
            className="vm-ghost-btn is-danger"
            onClick={onHideSelected}
            disabled={selectedRowKeys.length === 0}
          >
            <EyeInvisibleOutlined /> 排除选中
          </button>
          {hiddenFolderCount > 0 && (
            <button type="button" className="vm-ghost-btn" onClick={onToggleHidden}>
              <EyeOutlined /> {showHidden ? '收起' : '已排除'} ({hiddenFolderCount})
            </button>
          )}
        </div>
      </div>

      <div className="vm-table-wrap">
        <Table
          className="vm-table"
          dataSource={filteredFolders}
          columns={columns}
          rowKey="key"
          size="small"
          pagination={false}
          scroll={{ y: 286 }}
          locale={{ emptyText: <div className="vm-table-empty">没有匹配的场次，试试调整搜索关键词</div> }}
          onRow={(record) => ({
            onClick: () => onRowClick(record),
            className: [
              selectedRowKeys.includes(record.key) ? 'vm-row-selected' : '',
              record.key === selectedFolderKey ? 'vm-row-active' : ''
            ].filter(Boolean).join(' ')
          })}
          rowSelection={{
            selectedRowKeys,
            onChange: (keys) => onSelectionChange(keys)
          }}
        />
      </div>
    </section>
  )
})

MergeTable.displayName = 'MergeTable'

export default MergeTable