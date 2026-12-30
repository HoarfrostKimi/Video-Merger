// RecordingConsoleView.tsx - 视频合并 App 内的「录播」页：只加载主进程托管的回环地址
import { useCallback, useEffect, useState } from 'react'
import { Button, Spin } from 'antd'
import { ExclamationCircleOutlined, ReloadOutlined, VideoCameraOutlined } from '@ant-design/icons'

function RecordingConsoleView(): JSX.Element {
  const [status, setStatus] = useState<RecordingConsoleStatus | null>(null)
  const [error, setError] = useState('')
  const [retrying, setRetrying] = useState(false)

  const refreshStatus = useCallback(async (): Promise<void> => {
    if (!window.api?.getRecordingConsoleStatus) return
    try {
      const next = await window.api.getRecordingConsoleStatus()
      setStatus(next)
      setError('')
    } catch (e) {
      setError((e as Error)?.message || '读取录播监控状态失败')
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
    const timer = window.setInterval(() => { void refreshStatus() }, 5000)
    return () => window.clearInterval(timer)
  }, [refreshStatus])

  const handleRetry = useCallback(async (): Promise<void> => {
    if (!window.api?.retryRecordingConsole || retrying) return
    setRetrying(true)
    setError('')
    try {
      const next = await window.api.retryRecordingConsole()
      setStatus(next)
    } catch (e) {
      setError((e as Error)?.message || '重启录播监控失败')
    } finally {
      setRetrying(false)
    }
  }, [retrying])

  const failed = status?.state === 'error' || (!status && !!error)
  const starting = !failed && (!status || status.state === 'starting')
  const failureMessage = error || status?.message || '录播监控暂时不可用'

  return (
    <section className="vm-recording-card" aria-label="录播监控">
      {status?.state === 'ready' && status.bltOnline === false && (
        <div className="vm-recording-notice" role="status">
          <span>录制引擎 biliLive-tools 未连接，请确认它已启动；已经开始的录制不会受本窗口影响。</span>
          <button type="button" className="vm-recording-link" onClick={() => { void refreshStatus() }}>
            重新检测
          </button>
        </div>
      )}

      {starting && (
        <div className="vm-recording-state">
          <Spin size="large" />
          <div className="vm-recording-state-title">正在启动录播监控</div>
          <div className="vm-recording-state-sub">首次加载会读取房间和录制目录，请稍等</div>
        </div>
      )}

      {failed && (
        <div className="vm-recording-state">
          <span className="vm-recording-state-icon"><ExclamationCircleOutlined /></span>
          <div className="vm-recording-state-title">录播监控没有启动成功</div>
          <div className="vm-recording-state-sub">{failureMessage}</div>
          <Button type="primary" icon={<ReloadOutlined />} loading={retrying} onClick={() => { void handleRetry() }}>
            重启录播监控
          </Button>
        </div>
      )}

      {status?.state === 'ready' && status.url && (
        <iframe
          key={status.url}
          className="vm-recording-frame"
          src={status.url}
          title="录播监控"
          allow="autoplay; fullscreen"
        />
      )}

      {!starting && !failed && status?.state !== 'ready' && (
        <div className="vm-recording-state">
          <span className="vm-recording-state-icon"><VideoCameraOutlined /></span>
          <div className="vm-recording-state-title">录播监控尚未就绪</div>
          <div className="vm-recording-state-sub">{failureMessage}</div>
          <Button type="primary" icon={<ReloadOutlined />} loading={retrying} onClick={() => { void handleRetry() }}>
            重试
          </Button>
        </div>
      )}
    </section>
  )
}

export default RecordingConsoleView
