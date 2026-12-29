import React, { useMemo, useState } from 'react'
import { Button, Card, Input, Select, Space, Table, Tag, Typography } from 'antd'
import { ClearOutlined, EyeInvisibleOutlined, EyeOutlined, SearchOutlined } from '@ant-design/icons'
import type { ColumnsType } from 'antd/es/table'
import { formatSize } from '../utils/format'
import { filterByTitleOrDate } from '../../../shared/groupFilter'

const { Text } = Typography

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
  genMergeFileName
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

  const columns = useMemo<ColumnsType<FolderGroup>>(() => [
    { title: '日期', dataIndex: 'date', key: 'date', width: 110, align: 'center', render: (date: string) => <Tag color="blue">{date}</Tag> },
    { title: '标题', dataIndex: 'title', key: 'title', ellipsis: true, render: (title: string) => <Text>{title}</Text> },
    { title: '片段', dataIndex: 'fileCount', key: 'fileCount', width: 80, align: 'center', render: (count: number) => <Tag color="blue">{count}</Tag> },
    { title: '类型', dataIndex: 'folderName', key: 'type', width: 100, align: 'center', render: () => <Tag color="green">原始视频</Tag> },
    { title: '大小', dataIndex: 'totalSize', key: 'totalSize', width: 120, align: 'right', render: (size: number) => formatSize(size) },
    {
      title: '输出文件',
      dataIndex: 'key',
      key: 'output',
      ellipsis: true,
      render: (_: string, record: FolderGroup) => <Text type="secondary">{genMergeFileName(record)}.mp4</Text>
    }
  ], [genMergeFileName])

  return (
    <Card
      size="small"
      style={{ marginBottom: 16, borderRadius: 10 }}
      title={
        <Space>
          <Text strong style={{ fontSize: 14 }}>待合并视频</Text>
          <Tag color="green">发现 {folders.length} 组待合并，共 {folders.reduce((s, f) => s + f.fileCount, 0)} 个片段</Tag>
        </Space>
      }
      extra={
        <Space size={4} wrap>
          <Input
            size="small"
            placeholder="搜索标题/日期..."
            prefix={<SearchOutlined />}
            value={searchText}
            onChange={(e) => handleSearchChange(e.target.value)}
            allowClear
            style={{ width: 160 }}
          />
          <Select
            size="small"
            value={sortBy}
            onChange={(v) => {
              setSortBy(v)
              try { localStorage.setItem(SORT_STORAGE_KEY, v) } catch { /* ignore */ }
            }}
            style={{ width: 130 }}
            options={SORT_OPTIONS}
          />
          <Button
            size="small"
            onClick={() => onSelectAll(allFilteredSelected ? [] : filteredFolders.map((f) => f.key))}
          >
            {allFilteredSelected ? '取消全选' : (searchText.trim() ? '全选当前筛选' : '全选')}
          </Button>
          <Button size="small" onClick={onClearSelection} icon={<ClearOutlined />}>
            清空选择
          </Button>
          <Button size="small" danger icon={<EyeInvisibleOutlined />} onClick={onHideSelected}>
            排除选中
          </Button>
          {hiddenFolderCount > 0 && (
            <Button size="small" icon={<EyeOutlined />} onClick={onToggleHidden}>
              查看已排除 ({hiddenFolderCount})
            </Button>
          )}
        </Space>
      }
    >
      <Table
        dataSource={filteredFolders}
        columns={columns}
        rowKey="key"
        size="small"
        pagination={false}
        scroll={{ y: 250 }}
        onRow={(record) => ({
          onClick: () => onRowClick(record),
          style: {
            cursor: 'pointer',
            background: selectedRowKeys.includes(record.key) || record.key === selectedFolderKey
              ? 'var(--color-bg-info, #e6f4ff)'
              : undefined
          }
        })}
        rowSelection={{
          selectedRowKeys,
          onChange: (keys) => onSelectionChange(keys)
        }}
      />
    </Card>
  )
})

MergeTable.displayName = 'MergeTable'

export default MergeTable
