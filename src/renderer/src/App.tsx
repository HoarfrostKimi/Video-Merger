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