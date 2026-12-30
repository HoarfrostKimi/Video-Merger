import React, { useMemo, useState } from 'react'
import { Button, Input, Modal, Popconfirm, Progress, Space, Table, Tag, Typography } from 'antd'
import { UploadOutlined, CheckCircleOutlined, SyncOutlined, DeleteOutlined } from '@ant-design/icons'
import type { ColumnsType } from 'antd/es/table'
import { formatUploadName, formatTime, formatSize } from '../utils/format'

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
  uploading: boolean
  uploadElapsed: number
  uploadDone: boolean
  uploadingFileNames: string[]
  selectedKeys: React.Key[]
  onClose: () => void
  onSelectChange: (keys: React.Key[]) => void
  onUpload: (selectedPaths: string[]) => Promise<void>
  onDeleteFile?: (path: string) => void
}

const UploadModal: React.FC<UploadModalProps> = React.memo(({
  visible,
  mergedFiles,
  uploading,
  uploadElapsed,
  uploadDone,
  uploadingFileNames,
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
          <span>{uploading ? '投稿进度' : '待投稿文件'}</span>
          <Tag color="blue">{mergedFiles.length} 个文件</Tag>
        </Space>
      }
      open={visible}
      onCancel={uploading ? undefined : onClose}
      closable={!uploading}
      maskClosable={!uploading}
      centered
      width={860}
      className="vm-fit-modal vm-upload-modal"
      wrapClassName="vm-fit-modal-wrap"
      footer={
        uploading ? (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <Text type="secondary">已用时 {formatTime(uploadElapsed)}</Text>
            <Space>
              <Button onClick={onClose}>{uploadDone ? '完成' : '关闭并停止本地等待'}</Button>
            </Space>
          </div>
        ) : (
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
                loading={uploading}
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
        )
      }
    >
      {uploading ? (
        <div style={{ padding: '16px 0' }}>
          <div style={{ marginBottom: 16, textAlign: 'center' }}>
            {uploadDone ? (
              <div>
                <CheckCircleOutlined style={{ fontSize: 36, color: 'var(--vm-success)' }} />
                <div style={{ marginTop: 8, fontSize: 16, fontWeight: 500 }}>投稿完成！</div>
              </div>
            ) : (
              <div>
                <SyncOutlined spin style={{ fontSize: 36, color: 'var(--color-primary)' }} />
                <div style={{ marginTop: 8, fontSize: 16, fontWeight: 500 }}>B站扩展正在处理投稿...</div>
                <Text type="secondary">请勿关闭B站投稿页面（本地等待超时或点关闭后会停止等待，不会中断已打开的页面）</Text>
              </div>
            )}
          </div>
          <Progress
            percent={uploadDone ? 100 : undefined}
            status={uploadDone ? 'success' : 'active'}
            showInfo={uploadDone}
          />
          {uploadingFileNames.length > 0 && (
            <div style={{ marginTop: 16, maxHeight: 280, overflow: 'auto' }}>
              {uploadingFileNames.map((name, i) => (
                <div key={i} style={{ padding: '6px 0', borderBottom: '1px solid var(--vm-hairline)', display: 'flex', alignItems: 'center', gap: 8 }}>
                  {uploadDone
                    ? <CheckCircleOutlined style={{ color: 'var(--vm-success)' }} />
                    : <SyncOutlined spin style={{ color: 'var(--color-primary)', fontSize: 12 }} />}
                  <Text style={{ fontSize: 13 }}>{i + 1}. {formatUploadName(name)}</Text>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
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
        </>
      )}
    </Modal>
  )
})

UploadModal.displayName = 'UploadModal'

export default UploadModal
