// MonitorWallWindow.tsx - 监控室独立原生窗口：黑底多画面监播墙，不渲染主应用壳 / 侧栏 / Tab
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Button, Spin } from 'antd'
import MonitorWall from './recording/MonitorWall'
import {
  formatApiError,
  recRequest,
  type RecordingRoom,
} from './recording/recordingApi'

/** 定时兜底轮询：有主进程推送时放宽到 15 秒，无推送时维持 5 秒；页面隐藏时跳过，避免后台空转 */
const POLL_INTERVAL_MS = 5000
const POLL_INTERVAL_PUSH_MS = 15000

function MonitorWallWindow(): JSX.Element {
  const [status, setStatus] = useState<RecordingConsoleStatus | null>(null)
  const [rooms, setRooms] = useState<RecordingRoom[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [retrying, setRetrying] = useState(false)

  const mountedRef = useRef(true)
  const seqRef = useRef(0)

  const refreshStatus = useCallback(async (): Promise<void> => {
    if (!window.api?.getRecordingConsoleStatus) return
    try {
      const next = await window.api.getRecordingConsoleStatus()
      if (!mountedRef.current) return
      setStatus(next)
      setError('')
    } catch (e) {
      if (!mountedRef.current) return
      setError(formatApiError(e, '读取录播监控状态失败'))
    }
  }, [])

  const refreshRooms = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current
    try {
      const res = await recRequest<{ list: RecordingRoom[]; error?: string }>('/api/rooms')
      if (!mountedRef.current || seq !== seqRef.current) return
      setRooms(res.list || [])
      if (res.error) setError(res.error)
      else setError('')
    } catch (e) {
      if (!mountedRef.current || seq !== seqRef.current) return
      setError(formatApiError(e, '读取直播间列表失败'))
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    // 原生窗口标题固定为「监控室」，避免 index.html 的默认标题覆盖 BrowserWindow title
    document.title = '监控室'

    // 独立窗口不渲染 App 壳，需自己把主应用的明暗主题同步到根元素，弹窗/Select 才能跟随深色
    let disposed = false
    const syncTheme = async (): Promise<void> => {
      if (!window.api?.loadConfig) return
      try {
        const config = await window.api.loadConfig()
        if (disposed) return
        if (config?.darkMode !== undefined) {
          document.documentElement.setAttribute('data-theme', config.darkMode ? 'dark' : 'light')
        }
      } catch {
        // 读取配置失败时保持默认浅色主题
      }
    }
    void syncTheme()
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible') return
      void syncTheme()
      // 恢复可见时立即补一次状态与房间刷新，不必等下一个 5 秒轮询
      void refreshStatus()
      void refreshRooms()
    }
    document.addEventListener('visibilitychange', onVisible)

    void refreshStatus()
    void refreshRooms()
    const pushAvailable = typeof window.api?.onRecordingUpdated === 'function'
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      void refreshStatus()
      void refreshRooms()
    }, pushAvailable ? POLL_INTERVAL_PUSH_MS : POLL_INTERVAL_MS)

    // 主进程推送：250ms 防抖后同时刷新状态与房间列表；页面隐藏时跳过
    let pushTimer: number | null = null
    let offPush: (() => void) | null = null
    if (pushAvailable) {
      offPush = window.api.onRecordingUpdated(() => {
        if (document.visibilityState === 'hidden') return
        if (pushTimer != null) window.clearTimeout(pushTimer)
        pushTimer = window.setTimeout(() => {
          pushTimer = null
          if (document.visibilityState === 'hidden') return
          void refreshStatus()
          void refreshRooms()
        }, 250)
      })
    }
    return () => {
      mountedRef.current = false
      disposed = true
      window.clearInterval(timer)
      if (pushTimer != null) window.clearTimeout(pushTimer)
      if (typeof offPush === 'function') offPush()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refreshStatus, refreshRooms])

  const handleRetry = useCallback(async (): Promise<void> => {
    if (!window.api?.retryRecordingConsole || retrying) return
    setRetrying(true)
    setError('')
    try {
      const next = await window.api.retryRecordingConsole()
      if (!mountedRef.current) return
      setStatus(next)
      await refreshRooms()
    } catch (e) {
      if (!mountedRef.current) return
      setError(formatApiError(e, '重启录播监控失败'))
    } finally {
      if (mountedRef.current) setRetrying(false)
    }
  }, [retrying, refreshRooms])

  const ready = status?.state === 'ready' && !!status.url
  const failed = status?.state === 'error' || (!status && !!error)
  const starting = !failed && (!status || status.state === 'starting')

  return (
    <div
      style={{
        width: '100vw',
        height: '100vh',
        background: '#000000',
        color: '#F3F6FE',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      {starting && (
        <div style={stateWrapStyle}>
          <Spin size="large" />
          <div style={stateTitleStyle}>正在启动录播服务</div>
          <div style={stateSubStyle}>首次加载会读取直播间列表，请稍等…</div>
        </div>
      )}

      {failed && (
        <div style={stateWrapStyle}>
          <div style={stateTitleStyle}>录播服务没有启动成功</div>
          <div style={stateSubStyle}>{error || status?.message || '监控暂时不可用'}</div>
          <Button type="primary" loading={retrying} onClick={() => { void handleRetry() }}>
            重试
          </Button>
        </div>
      )}

      {ready && (
        <MonitorWall
          baseUrl={status!.url}
          rooms={rooms}
          loading={loading}
          variant="window"
        />
      )}

      {!starting && !failed && !ready && (
        <div style={stateWrapStyle}>
          <div style={stateTitleStyle}>录播服务尚未就绪</div>
          <div style={stateSubStyle}>{error || status?.message || '监控暂时不可用'}</div>
          <Button type="primary" loading={retrying} onClick={() => { void handleRetry() }}>
            重试
          </Button>
        </div>
      )}
    </div>
  )
}

const stateWrapStyle: CSSProperties = {
  flex: 1,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 12,
  padding: 24,
  textAlign: 'center',
}

const stateTitleStyle: CSSProperties = {
  fontSize: 16,
  fontWeight: 600,
}

const stateSubStyle: CSSProperties = {
  fontSize: 13,
  color: 'rgba(243, 246, 254, 0.6)',
  maxWidth: 360,
}

export default MonitorWallWindow
