// SettingsPanel.tsx - 原生录播设置：活动 HLS 会话、录制目录、转码工具与当前服务端口
import { useCallback, useEffect, useState } from 'react'
import { Button, Spin, message } from 'antd'
import {
  CloseCircleOutlined,
  FolderOpenOutlined,
  ReloadOutlined,
  ToolOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import {
  formatApiError,
  formatDateTime,
  recRequest,
  type RecordingConfig,
  type RecordingHlsSession,
} from './recordingApi'

interface SettingsPanelProps {
  baseUrl: string
  port: number
}

function SettingsPanel({ baseUrl, port }: SettingsPanelProps): JSX.Element {
  const [config, setConfig] = useState<RecordingConfig | null>(null)
  const [sessions, setSessions] = useState<RecordingHlsSession[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [stoppingKey, setStoppingKey] = useState<string | null>(null)

  const load = useCallback(async (silent = false): Promise<void> => {
    if (!silent) setLoading(true)
    try {
      const [cfg, hls] = await Promise.all([
        recRequest<RecordingConfig>('/api/config'),
        recRequest<{ list: RecordingHlsSession[] }>('/api/hls').catch(() => ({ list: [] })),
      ])
      setConfig(cfg)
      setSessions(hls.list || [])
      setError('')
    } catch (e) {
      if (!silent) setError(formatApiError(e, '读取录播设置失败'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = window.setInterval(() => { void load(true) }, 5000)
    return () => window.clearInterval(timer)
  }, [load])

  const stopSession = async (session: RecordingHlsSession): Promise<void> => {
    setStoppingKey(session.key)
    try {
      await recRequest(`/api/hls/${encodeURIComponent(session.key)}/stop`, { method: 'POST' })
      message.success('已停止这路临时推流')
      await load(true)
    } catch (e) {
      message.error(formatApiError(e, '停止会话失败'))
    } finally {
      setStoppingKey(null)
    }
  }

  if (loading && !config) {
    return <div className="vm-rec-loading"><Spin /><span>正在读取录播设置…</span></div>
  }

  return (
    <div className="vm-rec-panel vm-rec-settings">
      {error && (
        <div className="vm-rec-inline-alert is-error">
          <span>{error}</span>
          <Button size="small" onClick={() => { void load() }}>重试</Button>
        </div>
      )}

      <div className="vm-rec-settings-grid">
        <section className="vm-rec-settings-card">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><VideoCameraOutlined /></span>
            <div>
              <h3>本机录播服务</h3>
              <p>只监听回环地址，供视频合并 App 的录播工作区使用</p>
            </div>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => { void load() }}>刷新</Button>
          </div>
          <div className="vm-rec-kv-list">
            <div><span>服务地址</span><code>127.0.0.1:{config?.port || port}</code></div>
            <div><span>并行推流上限</span><code>{config?.hlsLimit ?? '—'} 路</code></div>
            <div><span>录制引擎</span><code>biliLive-tools（独立运行）</code></div>
          </div>
          <div className="vm-rec-settings-note">
            关闭视频合并 App 只会停掉本服务与临时预览流，不会结束 biliLive-tools，已经开始的录制会继续。
          </div>
        </section>

        <section className="vm-rec-settings-card">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><FolderOpenOutlined /></span>
            <div>
              <h3>录制与输出目录</h3>
              <p>沿用工作台的输入/输出目录，不用在录播里再配一遍</p>
            </div>
          </div>
          <div className="vm-rec-kv-list">
            <div>
              <span>录制目录</span>
              <div className="vm-rec-path-list">
                {(config?.recordRoots && config.recordRoots.length > 0)
                  ? config.recordRoots.map((p) => <code key={p} title={p}>{p}</code>)
                  : <em>尚未配置录制目录</em>}
              </div>
            </div>
            <div>
              <span>合并成品目录</span>
              {config?.mergedDir ? <code title={config.mergedDir}>{config.mergedDir}</code> : <em>尚未配置输出目录</em>}
            </div>
          </div>
        </section>

        <section className="vm-rec-settings-card">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><ToolOutlined /></span>
            <div>
              <h3>转封装与截图工具</h3>
              <p>用于把 FLV 分段临时转成可在页面内预览的 MP4 / HLS</p>
            </div>
          </div>
          <div className="vm-rec-kv-list">
            <div>
              <span>FFmpeg 路径</span>
              {config?.ffmpeg ? <code title={config.ffmpeg}>{config.ffmpeg}</code> : <em>未找到可用路径</em>}
            </div>
            <div><span>当前页面地址</span><code>{baseUrl}</code></div>
          </div>
        </section>

        <section className="vm-rec-settings-card is-wide">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><VideoCameraOutlined /></span>
            <div>
              <h3>活动推流会话</h3>
              <p>直播预览、跟录预览产生的临时 HLS 流；关闭预览后会自动收掉，也可在这里手动停止</p>
            </div>
            <span className="vm-rec-session-count">{sessions.length} 路</span>
          </div>
          {sessions.length === 0 ? (
            <div className="vm-rec-settings-empty">现在没有正在推流的会话。</div>
          ) : (
            <div className="vm-rec-session-list">
              {sessions.map((session) => (
                <div key={session.key} className="vm-rec-session-item">
                  <span className={`vm-rec-session-state ${session.alive ? 'is-alive' : 'is-ended'}`}>
                    <i className={`vm-rec-dot ${session.alive ? 'is-blue' : 'is-gray'}`} />
                    {session.alive ? '推流中' : '已结束'}
                  </span>
                  <div className="vm-rec-session-copy">
                    <strong title={session.label || session.key}>{session.label || session.key}</strong>
                    <span>
                      {session.kind === 'live' ? '直播预览' : session.kind === 'follow' ? '跟录预览' : '临时推流'}
                      {session.startedAt ? ` · ${formatDateTime(session.startedAt, true)} 开始` : ''}
                    </span>
                  </div>
                  <Button
                    size="small"
                    danger
                    icon={<CloseCircleOutlined />}
                    loading={stoppingKey === session.key}
                    onClick={() => { void stopSession(session) }}
                  >
                    停止
                  </Button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}

export default SettingsPanel
