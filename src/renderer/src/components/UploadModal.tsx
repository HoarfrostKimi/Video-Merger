import React, { useMemo, useState } from 'react'
import { Button, Input, Modal, Popconfirm, Space, Table, Tag, Typography } from 'antd'
import { UploadOutlined, DeleteOutlined } from '@ant-design/icons'
import type { ColumnsType } from 'antd/es/table'
import { formatUploadName, formatSize } from '../utils/format'

const { Text } = Typography

interface MergedFile {
  index: number
  name: string
  path: string
  mtime: number
  size?: number
}

interface UploadModalProps {
  visible: boolean
  mergedFiles: MergedFile[]
  selectedKeys: React.Key[]
  onClose: () => void
  onSelectChange: (keys: React.Key[]) => void
  onUpload: (selectedPaths: string[]) => Promise<void>
  onDeleteFile?: (path: string) => void
}

const UploadModal: React.FC<UploadModalProps> = React.memo(({
  visible,
  mergedFiles,
  selectedKeys,
  onClose,
  onSelectChange,
  onUpload,
  onDeleteFile
}) => {
  const [search, setSearch] = useState('')
  const filteredFiles = useMemo(() => {
    const kw = search.trim().toLowerCase()
    if (!kw) return mergedFiles
    return mergedFiles.filter((f) => f.name.toLowerCase().includes(kw) || f.path.toLowerCase().includes(kw))
  }, [mergedFiles, search])

  const columns = useMemo<ColumnsType<MergedFile>>(() => {
    const cols: ColumnsType<MergedFile> = [
      { title: '#', key: 'no', width: 50, align: 'center', render: (_: unknown, __: unknown, index: number) => index + 1 },
      { title: '文件名', dataIndex: 'name', key: 'name', ellipsis: true, render: (name: string) => <Text>{formatUploadName(name)}</Text> },
      {
        title: '直播/文件时间', dataIndex: 'mtime', key: 'mtime', width: 150, align: 'center',
        render: (mtime: number) => {
          const d = new Date(mtime)
          const pad = (n: number) => String(n).padStart(2, '0')
          return <Text type="secondary">{d.getFullYear()}-{pad(d.getMonth() + 1)}-{pad(d.getDate())} {pad(d.getHours())}:{pad(d.getMinutes())}</Text>
        }
      },
      { title: '大小', key: 'size', width: 95, align: 'right', render: (_: unknown, r: MergedFile) => (r.size !== undefined ? formatSize(r.size) : '-') },
      { title: '路径', dataIndex: 'path', key: 'path', ellipsis: true, render: (path: string) => <Text type="secondary" style={{ fontSize: 12 }}>{path}</Text> }
    ]
    if (onDeleteFile) {
      cols.push({
        title: '操作', key: 'actions', width: 80, align: 'center',
        render: (_: unknown, record: MergedFile) => (
          <Popconfirm title="将该文件移至回收站？" okText="删除" cancelText="取消" onConfirm={() => onDeleteFile(record.path)}>
            <Button size="small" danger icon={<DeleteOutlined />}>删除</Button>
          </Popconfirm>
        )
      })
    }
    return cols
  }, [onDeleteFile])

  return (
    <Modal
      title={
        <Space>
          <UploadOutlined style={{ color: 'var(--color-primary)' }} />
          <span>待投稿文件</span>
          <Tag color="blue">{mergedFiles.length} 个文件</Tag>
        </Space>
      }
      open={visible}
      onCancel={onClose}
      centered
      width={860}
      className="vm-fit-modal vm-upload-modal"
      wrapClassName="vm-fit-modal-wrap"
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <Space>
            <Button size="small" onClick={() => onSelectChange(filteredFiles.map((f) => f.index))}>
              {search.trim() ? '全选筛选结果' : '全选'}
            </Button>
            <Button size="small" onClick={() => onSelectChange([])}>取消全选</Button>
          </Space>
          <Space>
            <Button onClick={onClose}>关闭</Button>
            <Button
              type="primary"
              icon={<UploadOutlined />}
              disabled={selectedKeys.length === 0}
              onClick={async () => {
                const selectedPaths = mergedFiles
                  .filter((f) => selectedKeys.includes(f.index))
                  .map((f) => f.path)
                await onUpload(selectedPaths)
              }}
            >
              投稿选中文件
            </Button>
          </Space>
        </div>
      }
    >
      <Input.Search
        allowClear
        placeholder="搜索文件名或路径..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        style={{ marginBottom: 12, maxWidth: 320 }}
      />
      <Table
        dataSource={filteredFiles}
        rowKey="index"
        size="small"
        pagination={false}
        scroll={{ y: 'min(400px, calc(100vh - 330px))' }}
        rowSelection={{
          selectedRowKeys: selectedKeys,
          onChange: (keys) => onSelectChange(keys)
        }}
        columns={columns}
        locale={{ emptyText: <span style={{ color: 'var(--color-text-secondary)' }}>暂无匹配的合并文件</span> }}
      />
    </Modal>
  )
})

UploadModal.displayName = 'UploadModal'

export default UploadModal
