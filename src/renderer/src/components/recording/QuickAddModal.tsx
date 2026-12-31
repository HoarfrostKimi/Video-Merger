// QuickAddModal.tsx - 原生快捷添加直播间：支持整段分享文案、批量房间号、先识别后添加
import { useEffect, useMemo, useState } from 'react'
import { Alert, Button, Input, Modal, Select, Switch } from 'antd'
import { CheckCircleFilled, CloseCircleFilled, SearchOutlined, PlusOutlined } from '@ant-design/icons'
import {
  PLATFORM_NAMES,
  PROVIDER_OPTIONS,
  formatApiError,
  parseQuickAddInputs,
  recRequest,
  type RecordingAddResult,
  type RecordingRoomResolveItem,
} from './recordingApi'

interface QuickAddModalProps {
  open: boolean
  onClose: () => void
  onAdded: (message: string) => void
}

function QuickAddModal({ open, onClose, onAdded }: QuickAddModalProps): JSX.Element {
  const [text, setText] = useState('')
  const [platform, setPlatform] = useState('DouYin')
  const [remarks, setRemarks] = useState('')
  const [autoCheck, setAutoCheck] = useState(true)
  const [resolving, setResolving] = useState(false)
  const [adding, setAdding] = useState(false)
  const [resolved, setResolved] = useState<RecordingRoomResolveItem[] | null>(null)
  const [error, setError] = useState('')

  const urls = useMemo(() => parseQuickAddInputs(text, platform), [text, platform])

  useEffect(() => {
    if (open) return
    setText('')
    setRemarks('')
    setError('')
    setResolved(null)
    setResolving(false)
    setAdding(false)
  }, [open])

  const handleResolve = async (): Promise<void> => {
    if (!urls.length) {
      setError('请先填写房间号，或直接粘贴直播分享文案')
      return
    }
    setResolving(true)
    setError('')
    setResolved(null)
    try {
      const res = await recRequest<{ results: RecordingRoomResolveItem[] }>('/api/rooms/resolve', {
        method: 'POST',
        body: { urls },
      })
      setResolved(res.results || [])
    } catch (e) {
      setError(formatApiError(e, '识别直播间失败'))
    } finally {
      setResolving(false)
    }
  }

  const handleAdd = async (): Promise<void> => {
    if (!urls.length) {
      setError('请先填写房间号，或直接粘贴直播分享文案')
      return
    }
    setAdding(true)
    setError('')
    try {
      const res = await recRequest<{ results: RecordingAddResult[] }>('/api/rooms', {
        method: 'POST',
        body: { urls, remarks: remarks.trim(), autoCheck },
      })
      const results = res.results || []
      const ok = results.filter((r) => r.ok)
      const bad = results.filter((r) => !r.ok)
      if (ok.length) {
        const names = ok.map((r) => r.owner || r.input).join('、')
        const extra = bad.length ? `；${bad.length} 个未添加` : ''
        onAdded(`已添加 ${ok.length} 个直播间：${names}${extra}`)
        onClose()
      } else {
        const reason = bad.map((r) => r.error || r.input).filter(Boolean).join('；')
        setError(reason || '没有添加成功，请检查房间号或链接')
      }
    } catch (e) {
      setError(formatApiError(e, '添加直播间失败'))
    } finally {
      setAdding(false)
    }
  }

  return (
    <Modal
      open={open}
      onCancel={() => { if (!adding) onClose() }}
      title="快捷添加直播间"
      width={620}
      destroyOnClose
      maskClosable={!adding}
      footer={[
        <Button key="cancel" onClick={onClose} disabled={adding}>取消</Button>,
        <Button key="resolve" icon={<SearchOutlined />} loading={resolving} disabled={adding} onClick={() => { void handleResolve() }}>
          识别预览
        </Button>,
        <Button key="add" type="primary" icon={<PlusOutlined />} loading={adding} disabled={resolving} onClick={() => { void handleAdd() }}>
          添加直播间
        </Button>,
      ]}
    >
      <div className="vm-rec-modal-tip">
        可以直接粘贴完整分享文案（会自动提取链接），也可以每行一个房间号，或用空格分隔批量填写。
      </div>
      <div className="vm-rec-form-row">
        <label>默认平台</label>
        <Select
          value={platform}
          options={PROVIDER_OPTIONS}
          style={{ width: 150 }}
          onChange={(value) => { setPlatform(value); setResolved(null) }}
        />
        <span className="vm-rec-form-hint">仅纯数字/自定义号按此平台拼链接，带链接的文案不受影响</span>
      </div>
      <Input.TextArea
        value={text}
        onChange={(e) => { setText(e.target.value); setResolved(null); setError('') }}
        rows={5}
        placeholder={'例如：\nhttps://live.douyin.com/123456\n或：123456 654321'}
        className="vm-rec-textarea"
      />
      <div className="vm-rec-form-row">
        <label>备注名</label>
        <Input
          value={remarks}
          onChange={(e) => setRemarks(e.target.value)}
          placeholder="可选，留空就用主播名"
          maxLength={40}
          style={{ flex: 1 }}
        />
      </div>
      <div className="vm-rec-form-row">
        <label>自动监控</label>
        <Switch checked={autoCheck} onChange={setAutoCheck} />
        <span className="vm-rec-form-hint">开启后，主播开播时会自动开始录制</span>
      </div>
      {urls.length > 0 && (
        <div className="vm-rec-parsed">
          <span>已识别 {urls.length} 个地址</span>
          <div className="vm-rec-parsed-list">
            {urls.slice(0, 4).map((u) => <span key={u} title={u}>{u}</span>)}
            {urls.length > 4 && <span>等 {urls.length} 个</span>}
          </div>
        </div>
      )}
      {error && <Alert type="error" showIcon message={error} style={{ marginTop: 12 }} />}
      {resolved && (
        <div className="vm-rec-resolve-list">
          {resolved.map((item) => (
            <div key={item.input} className={`vm-rec-resolve-item ${item.ok ? '' : 'is-error'}`}>
              {item.ok && item.info?.avatar ? (
                <img src={item.info.avatar} alt="" referrerPolicy="no-referrer" />
              ) : (
                <span className="vm-rec-resolve-avatar"><CheckCircleFilled /></span>
              )}
              <div className="vm-rec-resolve-copy">
                {item.ok ? (
                  <>
                    <strong>{item.info?.owner || item.info?.channelId || item.input}</strong>
                    <span>{PLATFORM_NAMES[item.info?.providerId || ''] || item.info?.providerId || '直播间'} · {item.info?.channelId || '—'}</span>
                  </>
                ) : (
                  <>
                    <strong><CloseCircleFilled /> 识别失败</strong>
                    <span>{item.input}：{item.error || '无法识别该地址'}</span>
                  </>
                )}
              </div>
              {item.ok && (
                <em className={item.exists ? 'is-exists' : 'is-new'}>{item.exists ? '已在列表' : '可添加'}</em>
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  )
}

export default QuickAddModal
