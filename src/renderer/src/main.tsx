import React, { Component, ErrorInfo, ReactNode } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import MonitorWallWindow from './components/MonitorWallWindow'
import RecordingPlayerWindow from './components/recording/RecordingPlayerWindow'
import './assets/styles/global.css'

// 独立窗口：URL hash 命中 #monitor-wall / #recording-player 时只渲染对应窗口，不挂载主应用壳
const isMonitorWallWindow = window.location.hash === '#monitor-wall'
const isRecordingPlayerWindow = window.location.hash === '#recording-player'

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Render Error:', error, info)
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, fontFamily: 'monospace', color: 'red' }}>
          <h2>渲染错误</h2>
          <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: '#f5f5f5', padding: 12 }}>
            {this.state.error.message}
            {'\n'}{this.state.error.stack}
          </pre>
        </div>
      )
    }
    return this.props.children
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      {isRecordingPlayerWindow
        ? <RecordingPlayerWindow />
        : isMonitorWallWindow ? <MonitorWallWindow /> : <App />}
    </ErrorBoundary>
  </React.StrictMode>
)
