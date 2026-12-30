import { useState, useEffect, useMemo } from 'react'
import { ConfigProvider, theme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import Home from './pages/Home'

const FONT_STACK = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Segoe UI Variable", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif'

function App(): JSX.Element {
  const [darkMode, setDarkMode] = useState(false)

  // 把主题挂到根元素上，让挂载在 body 下的 Drawer/Modal/Message 等 Portal 也能拿到深色变量
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', darkMode ? 'dark' : 'light')
  }, [darkMode])

  // 启动时从配置加载主题设置
  useEffect(() => {
    if (!window.api) return
    ;(async () => {
      try {
        const config = await window.api.loadConfig()
        if (config.darkMode !== undefined) {
          setDarkMode(config.darkMode)
          // 初始化原生主题（窗口标题栏）
          window.api.setNativeTheme(config.darkMode)
        }
      } catch {
        // ignore
      }
    })()
  }, [])

  // 主题切换时保存到配置并同步到原生主题
  const handleToggleDarkMode = (value: boolean): void => {
    setDarkMode(value)
    if (window.api) {
      window.api.saveConfig({ darkMode: value })
      window.api.setNativeTheme(value)
    }
  }

  // 渲染层错误上报 + 主线程卡顿看门狗：异常写入每日故障报告，首页健康通知会提示
  useEffect(() => {
    if (!window.api?.reportDiagnosticEvent) return
    const report = (payload: { kind: string; message: string; stack?: string; task?: string; durationMs?: number }): void => {
      try {
        void window.api.reportDiagnosticEvent(payload).catch(() => { /* 上报失败不影响界面 */ })
      } catch {
        // ignore
      }
    }

    const onError = (event: ErrorEvent): void => {
      const msg = event.message || '渲染进程脚本错误'
      report({
        kind: 'error',
        message: msg,
        stack: event.error?.stack,
        task: `renderer@${event.filename || 'unknown'}:${event.lineno || 0}:${event.colno || 0}`
      })
    }
    const onRejection = (event: PromiseRejectionEvent): void => {
      const reason = event.reason
      const err = reason instanceof Error ? reason : null
      report({
        kind: 'unhandled-rejection',
        message: err ? err.message : typeof reason === 'string' ? reason : JSON.stringify(reason),
        stack: err?.stack,
        task: 'renderer-promise'
      })
    }

    let lastTick = performance.now()
    let lastJankAt = 0
    const onVisibilityChange = (): void => {
      // 页面隐藏/切回时计时器会被节流或暂停，重置基准避免误报
      lastTick = performance.now()
    }
    const jankTimer = window.setInterval(() => {
      const now = performance.now()
      const delta = now - lastTick
      lastTick = now
      if (document.visibilityState !== 'visible') return
      if (delta >= 2500 && now - lastJankAt >= 60000) {
        lastJankAt = now
        report({
          kind: 'jank',
          message: `页面渲染卡顿约 ${(delta / 1000).toFixed(1)} 秒`,
          durationMs: Math.round(delta),
          task: 'renderer-main-thread'
        })
      }
    }, 1000)

    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onRejection)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearInterval(jankTimer)
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onRejection)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  const themeConfig = useMemo(() => ({
    algorithm: darkMode ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: '#0A84FF',
      colorInfo: '#0A84FF',
      colorSuccess: '#30C759',
      colorWarning: '#FF9F0A',
      colorError: '#FF453A',
      borderRadius: 14,
      borderRadiusLG: 22,
      borderRadiusSM: 10,
      fontFamily: FONT_STACK,
      fontSize: 13,
      colorBgContainer: darkMode ? 'rgba(22, 30, 54, 0.55)' : 'rgba(255, 255, 255, 0.58)',
      colorBgElevated: darkMode ? '#131A2E' : '#FFFFFF',
      colorBgMask: darkMode ? 'rgba(2, 5, 14, 0.66)' : 'rgba(12, 20, 42, 0.32)',
      colorText: darkMode ? '#F3F6FE' : '#0B1220',
      colorTextSecondary: darkMode ? '#9BA7C2' : '#5B667A',
      colorTextTertiary: darkMode ? '#77839D' : '#8893A7',
      colorBorder: darkMode ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.12)',
      colorBorderSecondary: darkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.07)',
      controlHeight: 36,
      controlHeightSM: 30,
      controlHeightLG: 44,
      boxShadowSecondary: darkMode
        ? '0 24px 60px rgba(0, 0, 0, 0.55)'
        : '0 24px 60px rgba(30, 52, 110, 0.18)'
    },
    components: {
      Layout: {
        headerBg: 'transparent',
        bodyBg: 'transparent'
      }
    }
  }), [darkMode])

  return (
    <div data-theme={darkMode ? 'dark' : 'light'} style={{ height: '100%' }}>
      <ConfigProvider locale={zhCN} theme={themeConfig}>
        <Home darkMode={darkMode} onToggleDarkMode={handleToggleDarkMode} />
      </ConfigProvider>
    </div>
  )
}

export default App