import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Button, Checkbox, Collapse, Empty, List, message, Modal, Space, Tabs, Tag, Typography } from 'antd'
import { DeleteOutlined, ReloadOutlined } from '@ant-design/icons'
import { formatSize } from '../utils/format'
import { getErrorMessage } from '../../../shared/errorMessage'

const { Text } = Typography

interface FileCleanupModalProps {
  open: boolean
  onClose: () => void
  onDeleted: () => void
}

interface FileGroup {
  key: string
  date: string
  title: string
  files: CleanupFileItem[]
  totalSize: number
}

function groupBySession(items: CleanupFileItem[]): FileGroup[] {
  const map = new Map<string, FileGroup>()
  for (const item of items) {
    const k = item.sessionKey || `${item.date}|${item.title}`
    const g = map.get(k)
    if (g) {
      g.files.push(item)
      g.totalSize += item.size
    } else {
      map.set(k, { key: k, date: item.date, title: item.title, files: [item], totalSize: item.size })
    }
  }
  return Array.from(map.values()).sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title))
}

const FileCleanupModal: React.FC<FileCleanupModalProps> = ({ open, onClose, onDeleted }) => {
  const [segments, setSegments] = useState<CleanupFileItem[]>([])
  const [merged, setMerged] = useState<CleanupFileItem[]>([])
  const [activeTab, setActiveTab] = useState<string>('segments')
  const [loading, setLoading] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [segSelected, setSegSelected] = useState<Set<string>>(new Set())
  const [mergedSelected, setMergedSelected] = useState<Set<string>>(new Set())

  const segmentGroups = useMemo(() => groupBySession(segments), [segments])
  const mergedGroups = useMemo(() => groupBySession(merged), [merged])

  const load = useCallback(async () => {
    if (!window.api) return
    setLoading(true)
    try {
      const data = await window.api.listAllFiles()
      setSegments(data.segments)
      setMerged(data.merged)
      setSegSelected(new Set())
      setMergedSelected(new Set())
    } catch (e) {
      message.error(getErrorMessage(e, '加载文件列表失败'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open) load()
  }, [open, load])

  const isSegTab = activeTab === 'segments'
  const activeGroups = isSegTab ? segmentGroups : mergedGroups
  const activeSelected = isSegTab ? segSelected : mergedSelected
  const activeSetter = isSegTab ? setSegSelected : setMergedSelected

  const selectedBytes = useMemo(() => {
    let sum = 0
    for (const g of activeGroups) {
      for (const f of g.files) if (activeSelected.has(f.path)) sum += f.size
    }
    return sum
  }, [activeGroups, activeSelected])

  const toggleGroup = (group: FileGroup) => {
    const next = new Set(activeSelected)
    const allChecked = group.files.every((f) => next.has(f.path))
    for (const f of group.files) {
      if (allChecked) next.delete(f.path)
      else next.add(f.path)
    }
    activeSetter(next)
  }

  const toggleFile = (path: string, checked: boolean) => {
    const next = new Set(activeSelected)
    if (checked) next.add(path)
    else next.delete(path)
    activeSetter(next)
  }

  const toggleAll = () => {
    const allPaths = activeGroups.flatMap((g) => g.files.map((f) => f.path))
    const allChecked = allPaths.length > 0 && allPaths.every((p) => activeSelected.has(p))
    activeSetter(allChecked ? new Set() : new Set(allPaths))
  }

  const selectOlderThan7Days = () => {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
    const next = new Set<string>()
    for (const g of activeGroups) {
      for (const f of g.files) {
        const basis = (f.timestamp && f.timestamp > 0) ? f.timestamp : f.mtime
        if (basis && basis < cutoff) next.add(f.path)
      }
    }
    activeSetter(next)
  }

  const handleDelete = () => {
    const paths = Array.from(activeSelected)
    if (paths.length === 0) return
    const label = isSegTab ? '原始分段文件' : '已合并 MP4'
    Modal.confirm({
      title: `确认删除 ${paths.length} 个${label}（预计释放 ${formatSize(selectedBytes)}）？`,
      content: '文件将移至回收站，可从回收站还原（清空回收站后才不可恢复）。',
      okText: '移至回收站',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        setDeleting(true)
        try {
          const res = await window.api!.deleteFiles(paths)
          if (res.failed.length > 0) {
            message.warning(`已移至回收站 ${res.deleted} 个文件，${res.failed.length} 个失败`)
          } else {
            message.success(`已移至回收站 ${res.deleted} 个文件`)
          }
          await load()
          onDeleted()
        } catch (e) {
          message.error(getErrorMessage(e, '删除失败'))
        } finally {
          setDeleting(false)
        }
      }
    })
  }

  const renderFileRow = (item: CleanupFileItem) => (
    <List.Item key={item.path} style={{ padding: '4px 0' }}>
      <Checkbox
        checked={activeSelected.has(item.path)}
        onChange={(e) => toggleFile(item.path, e.target.checked)}
        style={{ marginRight: 8 }}
      >
        <Text type="secondary" style={{ fontSize: 12 }} ellipsis>{item.name}</Text>
      </Checkbox>
      <Text type="secondary" style={{ fontSize: 12, marginLeft: 8, flexShrink: 0 }}>{formatSize(item.size)}</Text>
    </List.Item>
  )

  const renderGroupList = (groups: FileGroup[], selected: Set<string>) =>
    groups.length === 0 ? (
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={isSegTab ? '暂无分段文件' : '暂无已合并文件'} />
    ) : (
      <Collapse
        ghost
        size="small"
        items={groups.map((g) => ({
          key: g.key,
          label: (
            <Space size={8} style={{ width: '100%' }}>
              <span onClick={(e) => e.stopPropagation()}>
                <Checkbox
                  checked={g.files.every((f) => selected.has(f.path))}
                  indeterminate={g.files.some((f) => selected.has(f.path)) && !g.files.every((f) => selected.has(f.path))}
                  onChange={() => toggleGroup(g)}
                />
              </span>
              <Tag color="blue" style={{ marginRight: 0 }}>{g.date}</Tag>
              <Text strong style={{ fontSize: 13 }} ellipsis>{g.title}</Text>
              <Text type="secondary" style={{ fontSize: 12, flexShrink: 0 }}>
                {g.files.length} 个文件 · {formatSize(g.totalSize)}
              </Text>
            </Space>
          ),
          children: (
            <div style={{ paddingLeft: 28 }}>
              <List size="small" dataSource={g.files} renderItem={renderFileRow} />
            </div>
          )
        }))}
      />
    )

  const tabPanel = (items: CleanupFileItem[], labelText: string, listNode: React.ReactNode, desc: string) => (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          {desc}（{items.length} 个文件）
        </Text>
        <Space size={8}>
          <Button type="link" size="small" style={{ padding: 0 }} onClick={selectOlderThan7Days}>勾选 7 天前</Button>
          <Button type="link" size="small" style={{ padding: 0 }} onClick={toggleAll}>
            {items.length > 0 && activeSelected.size === items.length ? '取消全选' : '全选'}
          </Button>
        </Space>
      </div>
      <Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 8 }}>
        {labelText} · 已选 {activeSelected.size} 个，预计释放 {formatSize(selectedBytes)}
      </Text>
      <div style={{ maxHeight: 'min(400px, calc(100vh - 430px))', overflowY: 'auto' }}>{listNode}</div>
    </div>
  )

  return (
    <Modal
      open={open}
      onCancel={onClose}
      title="清理文件（移至回收站，可还原）"
      centered
      width={820}
      className="vm-fit-modal vm-cleanup-modal"
      wrapClassName="vm-fit-modal-wrap"
      footer={[
        <Button key="reload" icon={<ReloadOutlined />} onClick={load} disabled={loading}>刷新</Button>,
        <Button key="close" onClick={onClose}>关闭</Button>,
        <Button
          key="delete"
          danger
          type="primary"
          icon={<DeleteOutlined />}
          onClick={handleDelete}
          loading={deleting}
          disabled={activeSelected.size === 0}
        >
          删除选中{isSegTab ? '原文件' : '已合并文件'}（{activeSelected.size}）
        </Button>
      ]}
      destroyOnClose
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="文件按「一场直播」分组：点击行文字可展开/收起，勾选框可选整场或单个文件，删除统一移至回收站。"
      />
      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={[
          {
            key: 'segments',
            label: <span>原文件 <Tag>{segmentGroups.length} 场</Tag></span>,
            children: tabPanel(segments, '删除后该场对应分段无法再合并', renderGroupList(segmentGroups, segSelected), '原始分段源文件')
          },
          {
            key: 'merged',
            label: <span>已合并文件 <Tag color="green">{mergedGroups.length} 场</Tag></span>,
            children: tabPanel(merged, '删除已合并 MP4 不影响原始分段', renderGroupList(mergedGroups, mergedSelected), '已合并 MP4 文件')
          }
        ]}
      />
    </Modal>
  )
}

export default FileCleanupModal
