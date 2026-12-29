import React from 'react'
import { Card, Button, Input, Space, Typography } from 'antd'
import { FolderOpenOutlined, ScanOutlined } from '@ant-design/icons'

const { Text } = Typography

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
    <Card size="small" style={{ marginBottom: 16, borderRadius: 10 }}>
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Text strong style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>📂 输入目录</Text>
        <Space wrap style={{ width: '100%' }}>
          <Input
            value={inputFolder}
            readOnly
            style={{ flex: 1, minWidth: 200 }}
            placeholder="请选择文件夹"
          />
          <Button icon={<FolderOpenOutlined />} onClick={onSelectInput}>
            浏览...
          </Button>
          {onOpenInput && (
            <Button disabled={!inputFolder} onClick={onOpenInput}>打开输入目录</Button>
          )}
        </Space>
        <Text strong style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>📁 输出目录</Text>
        <Space wrap style={{ width: '100%' }}>
          <Input
            value={outputFolder}
            readOnly
            style={{ flex: 1, minWidth: 200 }}
            placeholder="请选择输出文件夹"
          />
          <Button icon={<FolderOpenOutlined />} onClick={onSelectOutput}>
            浏览...
          </Button>
          {onOpenOutput && (
            <Button disabled={!outputFolder} onClick={onOpenOutput}>打开输出目录</Button>
          )}
          <Button type="primary" onClick={() => onScan()} loading={scanning} icon={<ScanOutlined />}>
            扫描视频
          </Button>
          {hiddenFolderCount > 0 && onToggleHidden && (
            <Button onClick={onToggleHidden}>
              {showHidden ? '收起' : '查看'}已排除 ({hiddenFolderCount})
            </Button>
          )}
        </Space>
        {inputFolder2 && (
          <Text type="secondary" copyable={{ text: inputFolder2 }} style={{ fontSize: 12 }}>
            额外扫描目录：{inputFolder2}
          </Text>
        )}
      </Space>
    </Card>
  )
})

FolderToolbar.displayName = 'FolderToolbar'

export default FolderToolbar
