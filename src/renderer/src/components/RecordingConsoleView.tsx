// RecordingConsoleView.tsx - 视频合并 App 内的原生「录播」工作区（房间管理 / 录像回放 / 录播设置；监控室为独立窗口）
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Spin, message } from 'antd'
import {
  AppstoreOutlined,
  DesktopOutlined,
  ExclamationCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SettingOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import { addRoomToMonitorWall } from './recording/MonitorWall'
import RoomsPanel from './recording/RoomsPanel'
import VideosPanel from './recording/VideosPanel'
import SettingsPanel from './recording/SettingsPanel'
import QuickAddModal from './recording/QuickAddModal'
import {
  formatApiError,
  recRequest,
  type RecordingOverview,
  type RecordingRoom,
} from './recording/recordingApi'
import '../assets/styles/recording-workspace.css'

type WorkspaceTab = 'rooms' | 'videos' | 'settings'

interface RecordingWorkspaceProps {
  baseUrl: string
  port: number
  engineOnline: boolean
  statusMessage: string
  onCheckStatus: () => Promise<void>
}

const TAB_ITEMS: Array<{ key: WorkspaceTab; label: string; hint: string; icon: JSX.Element }> = [
  { key: 'rooms', label: '房间管理', hint: '直播间与录制控制', icon: <AppstoreOutlined /> },
  { key: 'videos', label: '录像回放', hint: '按场次与主播查找', icon: <VideoCameraOutlined /> },
  { key: 'settings', label: '录播设置', hint: '目录与活动会话', icon: <SettingOutlined /> },
]

function RecordingWorkspace({ baseUrl, port, engineOnline, statusMessage, onCheckStatus }: RecordingWorkspaceProps): JSX.Element {
  const [tab, setTab] = useState<WorkspaceTab>('rooms')
  const [rooms, setRooms] = useState<RecordingRoom[]>([])
  const [overview, setOverview] = useState<RecordingOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [quickOpen, setQuickOpen] = useState(false)
  const [ownerPreset, setOwnerPreset] = useState<{ owner: string; nonce: number } | null>(null)

  const tabRef = useRef(tab)
  tabRef.current = tab
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  // 进行中的 loadData 计数：轮询发现上一次还没回来就跳过本轮，避免慢盘/弱网时请求堆积
  const loadInFlightRef = useRef(0)

  const loadData = useCallback(async (force = false, silent = false): Promise<void> => {
    const seq = ++requestSeqRef.current
    loadInFlightRef.current += 1
    if (!silent) setLoadError('')
    try {
      const [roomsRes, overviewRes] = await Promise.all([
        recRequest<{ list: RecordingRoom[]; error?: string }>(`/api/rooms${force ? '?force=1' : ''}`),
        recRequest<RecordingOverview>('/api/overview').catch(() => null),
      ])
      if (!mountedRef.current || seq !== requestSeqRef.current) return
      setRooms(roomsRes.list || [])
      if (overviewRes) setOverview(overviewRes)
      if (roomsRes.error) setLoadError(roomsRes.error)
      else if (!silent) setLoadError('')
    } catch (e) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return
      if (!silent) setLoadError(formatApiError(e, '读取直播间数据失败'))
    } finally {
      loadInFlightRef.current = Math.max(0, loadInFlightRef.current - 1)
      if (mountedRef.current && (!silent || tabRef.current === 'rooms')) setLoading(false)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void loadData(false, false).finally(() => setLoading(false))
    const pushAvailable = typeof window.api?.onRecordingUpdated === 'function'
    // 有主进程推送时，定时轮询只做兜底，放宽间隔减少无效请求；没有推送则维持 5 秒轮询
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      if (tabRef.current === 'settings') return
      if (loadInFlightRef.current > 0) return
      void loadData(false, true)
    }, pushAvailable ? 15000 : 5000)

    // 推送刷新：250ms 防抖合并短时间内的多次通知；隐藏或设置页跳过，上一次请求未回时稍后再试
    let pushTimer: number | null = null
    const scheduleLoad = (delay: number): void => {
      if (pushTimer != null) window.clearTimeout(pushTimer)
      pushTimer = window.setTimeout(() => {
        pushTimer = null
        if (!mountedRef.current) return
        if (document.visibilityState === 'hidden') return
        if (tabRef.current === 'settings') return
        if (loadInFlightRef.current > 0) {
          scheduleLoad(400)
          return
        }
        void loadData(true, true)
      }, delay)
    }
    let offPush: (() => void) | null = null
    if (pushAvailable) {
      offPush = window.api.onRecordingUpdated((event) => {
        if (event.type !== 'overview' && event.type !== 'data') return
        scheduleLoad(250)
      })
    }
    return () => {
      mountedRef.current = false
      window.clearInterval(timer)
      if (pushTimer != null) window.clearTimeout(pushTimer)
      if (typeof offPush === 'function') offPush()
    }
  }, [loadData])

  // 主动刷新：不闪加载态，直接把按钮转起来；切回房间管理时稍等一拍让卡片更新。
  const refresh = useCallback(async (force = true): Promise<void> => {
    setRefreshing(true)
    try {
      await loadData(force, true)
    } finally {
      if (mountedRef.current) setRefreshing(false)
    }
  }, [loadData])

  const handleAdded = useCallback((text: string): void => {
    message.success(text)
    setTab('rooms')
    void refresh(true)
  }, [refresh])

  const showVideosForOwner = useCallback((owner: string): void => {
    setOwnerPreset({ owner, nonce: Date.now() })
    setTab('videos')
  }, [])

  const openMonitorWall = useCallback(async (): Promise<void> => {
    if (!window.api?.openRecordingMonitorWall) return
    try {
      await window.api.openRecordingMonitorWall()
    } catch (e) {
      message.error(formatApiError(e, '打开监控室失败'))
    }
  }, [])

  const handleAddToMonitorWall = useCallback((room: RecordingRoom): void => {
    const res = addRoomToMonitorWall(room.id)
    if (res.ok) {
      message.success(`已将「${room.name}」加入监控室第 ${res.slot! + 1} 格`)
      message.info('点击页面顶部「打开监控室」查看')
    } else if (res.reason === 'exists') {
      message.info('该直播间已在监控室中')
    } else if (res.reason === 'full') {
      message.warning('监控室已没有空格，请先在监控室「管理」里调整布局或清空格子')
    }
  }, [])

  const roomsCount = rooms.length

  return (
    <div className="vm-rec-workspace">
      <header className="vm-rec-header">
        <div className="vm-rec-hero">
          <span className="vm-rec-hero-mark"><VideoCameraOutlined /></span>
          <div className="vm-rec-hero-copy">
            <div className="vm-rec-eyebrow">RECORDING STUDIO</div>
            <h1>录播工作台</h1>
            <p>监控直播间、控制录制，并在页面内直接预览直播与录像回放。</p>
          </div>
        </div>
        <div className="vm-rec-header-actions">
          <button
            type="button"
            className="vm-rec-btn-ghost"
            onClick={() => { void refresh(true) }}
            disabled={refreshing}
            title="刷新房间状态"
          >
            <ReloadOutlined spin={refreshing} />
            <span>刷新状态</span>
          </button>
          <button
            type="button"
            className="vm-rec-btn-primary"
            onClick={() => setQuickOpen(true)}
          >
            <PlusOutlined />
            <span>快捷添加</span>
          </button>
          <button
            type="button"
            className="vm-rec-btn-monitor"
            onClick={() => { void openMonitorWall() }}
            title="在独立窗口打开多画面监播墙"
          >
            <DesktopOutlined />
            <span>打开监控室</span>
          </button>
        </div>
      </header>

      <div className="vm-rec-tabs-row">
        <div className="vm-rec-tabs" role="tablist" aria-label="录播功能">
          {TAB_ITEMS.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={tab === item.key}
              className={`vm-rec-tab ${tab === item.key ? 'is-active' : ''}`}
              onClick={() => setTab(item.key)}
            >
              <span className="vm-rec-tab-icon">{item.icon}</span>
              <span className="vm-rec-tab-copy">
                <strong>{item.label}</strong>
                <em>{item.hint}</em>
              </span>
              {item.key === 'rooms' && roomsCount > 0 && <span className="vm-rec-tab-count">{roomsCount}</span>}
            </button>
          ))}
        </div>
        {!engineOnline && (
          <div className="vm-rec-engine-warning" role="status">
            <ExclamationCircleOutlined />
            <span>后台录制引擎未连接，当前无法查看或控制录制；可点击重启录播服务。</span>
            <button type="button" onClick={() => { void onCheckStatus() }}>
              {statusMessage ? '重新检测' : '重新检测'}
            </button>
          </div>
        )}
      </div>

      <div className="vm-rec-content">
        {tab === 'rooms' && (
          <RoomsPanel
            baseUrl={baseUrl}
            rooms={rooms}
            overview={overview}
            loading={loading}
            refreshing={refreshing}
            error={loadError}
            onRefresh={refresh}
            onShowVideos={showVideosForOwner}
            onAddToMonitorWall={handleAddToMonitorWall}
          />
        )}
        {tab === 'videos' && (
          <VideosPanel
            baseUrl={baseUrl}
            rooms={rooms}
            ownerPreset={ownerPreset}
          />
        )}
        {tab === 'settings' && (
          <SettingsPanel
            baseUrl={baseUrl}
            port={port}
          />
        )}
      </div>

      <QuickAddModal
        open={quickOpen}
        onClose={() => setQuickOpen(false)}
        onAdded={handleAdded}
      />
    </div>
  )
}

function RecordingConsoleView(): JSX.Element {
  const [status, setStatus] = useState<RecordingConsoleStatus | null>(null)
  const [error, setError] = useState('')
  const [retrying, setRetrying] = useState(false)
  const statusInFlightRef = useRef(false)

  const refreshStatus = useCallback(async (): Promise<void> => {
    if (!window.api?.getRecordingConsoleStatus) return
    if (statusInFlightRef.current) return
    statusInFlightRef.current = true
    try {
      const next = await window.api.getRecordingConsoleStatus()
      setStatus(next)
      setError('')
    } catch (e) {
      setError((e as Error)?.message || '读取录播监控状态失败')
    } finally {
      statusInFlightRef.current = false
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
    // 窗口隐藏时暂停状态轮询；恢复可见时立即补一次，避免后台空转与恢复后等 8 秒
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      void refreshStatus()
    }, 8000)
    // 主进程推送状态/数据变化时 200ms 防抖刷新，页面隐藏时不触发
    let pushTimer: number | null = null
    let offPush: (() => void) | null = null
    if (typeof window.api?.onRecordingUpdated === 'function') {
      offPush = window.api.onRecordingUpdated((event) => {
        if (event.type !== 'status' && event.type !== 'data') return
        if (document.visibilityState === 'hidden') return
        if (pushTimer != null) window.clearTimeout(pushTimer)
        pushTimer = window.setTimeout(() => {
          pushTimer = null
          if (document.visibilityState === 'hidden') return
          void refreshStatus()
        }, 200)
      })
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') void refreshStatus()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearInterval(timer)
      if (pushTimer != null) window.clearTimeout(pushTimer)
      if (typeof offPush === 'function') offPush()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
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
      {starting && (
        <div className="vm-recording-state">
          <Spin size="large" />
          <div className="vm-recording-state-title">正在启动录播服务</div>
          <div className="vm-recording-state-sub">首次加载会读取直播间列表和录制目录，请稍等</div>
        </div>
      )}

      {failed && (
        <div className="vm-recording-state">
          <span className="vm-recording-state-icon"><ExclamationCircleOutlined /></span>
          <div className="vm-recording-state-title">录播服务没有启动成功</div>
          <div className="vm-recording-state-sub">{failureMessage}</div>
          <Button type="primary" icon={<ReloadOutlined />} loading={retrying} onClick={() => { void handleRetry() }}>
            重启录播服务
          </Button>
        </div>
      )}

      {status?.state === 'ready' && status.url && (
        <RecordingWorkspace
          baseUrl={status.url}
          port={status.port}
          engineOnline={status.engineOnline}
          statusMessage={status.message}
          onCheckStatus={refreshStatus}
        />
      )}

      {!starting && !failed && status?.state !== 'ready' && (
        <div className="vm-recording-state">
          <span className="vm-recording-state-icon"><VideoCameraOutlined /></span>
          <div className="vm-recording-state-title">录播服务尚未就绪</div>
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
