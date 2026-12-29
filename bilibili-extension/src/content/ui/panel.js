// ui/panel.js - 助手面板：DOM 渲染、拖拽移动、设置持久化、开始/停止上传与错误包导出
import { batchUpload, stopActiveBatch } from '../flow.js'
import {
  logBuffer, MAX_LOG_BUFFER, setIsUploading, recordError, formatReportMarkdown, appendLogLine, loadErrorReports
} from '../core/errorReport.js'
import { parseTitle } from '../core/title.js'
import { STORAGE_KEYS } from '../config.js'
import { getStoredValue, setStoredValue, migrateLegacyLocalStorage, getAllowedVisibility } from '../core/storage.js'

/**
 * 版本标记：显示在面板标题右侧 + 每次运行的第一行日志。
 * 标题上看不到这个标记 = 浏览器里跑的还是旧代码（需在 chrome://extensions 重新加载扩展）。
 */
const BUILD_TAG = 'v8'
const COPY_BTN_DEFAULT = '📋 复制错误包（粘贴给 AI）'

const toBool = (v) => v === true || v === 'true'

export function createPanel() {
  const panel = document.createElement('div')
  panel.id = 'bili-helper-panel'
  panel.innerHTML = `
    <div class="bili-helper-header" id="bili-helper-header" title="按住标题栏可拖动面板">
      <span class="bili-helper-title">B站投稿助手 · ${BUILD_TAG}</span>
      <button class="bili-helper-minimize" id="bili-helper-min" title="最小化/展开">—</button>
    </div>
    <div class="bili-helper-body" id="bili-helper-body">
      <div class="bili-helper-section">
        <p class="bili-helper-desc">选择合并好的MP4文件，自动上传并提交到B站</p>
        <div class="bili-helper-setting-row">
          <span class="bili-helper-setting-label">可见范围</span>
          <select class="bili-helper-setting-select" id="bili-helper-visibility">
            <option value="公开可见">公开可见</option>
            <option value="仅自己可见" selected>仅自己可见</option>
            <option value="仅互关可见">仅互关可见</option>
          </select>
        </div>
        <label class="bili-helper-check-row">
          <input type="checkbox" id="bili-helper-draft-only" /> 只填好表单存草稿（不自动点投稿）
        </label>
        <label class="bili-helper-check-row">
          <input type="checkbox" id="bili-helper-cover-fallback" /> 截帧失败时允许用B站推荐封面兜底
        </label>
        <label class="bili-helper-file-btn">
          选择MP4文件
          <input type="file" id="bili-helper-files" multiple accept=".mp4" style="display:none" />
        </label>
      </div>
      <div id="bili-helper-file-list" style="display:none">
        <p class="bili-helper-file-count" id="bili-helper-count"></p>
        <div id="bili-helper-files-preview"></div>
        <button class="bili-helper-upload-btn" id="bili-helper-start">开始自动上传</button>
        <button class="bili-helper-stop-btn" id="bili-helper-stop" style="display:none">停止后续任务</button>
      </div>
      <div id="bili-helper-log" style="display:none">
        <button class="bili-helper-copy-btn" id="bili-helper-copy-report">${COPY_BTN_DEFAULT}</button>
        <span class="bili-helper-report-ts" id="bili-helper-report-ts"></span>
        <pre id="bili-helper-log-content"></pre>
      </div>
    </div>
  `
  document.body.appendChild(panel)

  const visibilitySelect = document.getElementById('bili-helper-visibility')
  const draftOnlyCb = document.getElementById('bili-helper-draft-only')
  const coverFallbackCb = document.getElementById('bili-helper-cover-fallback')
  const startBtn = document.getElementById('bili-helper-start')
  const stopBtn = document.getElementById('bili-helper-stop')

  // 设置持久化到 chrome.storage.local（B站页面脚本读不到），首次运行迁移旧 localStorage 数据
  migrateLegacyLocalStorage(Object.values(STORAGE_KEYS)).then(async () => {
    const savedVisibility = getAllowedVisibility(await getStoredValue(STORAGE_KEYS.visibility, '仅自己可见'))
    visibilitySelect.value = savedVisibility
    if (visibilitySelect.value !== savedVisibility) visibilitySelect.value = '仅自己可见'
    draftOnlyCb.checked = toBool(await getStoredValue(STORAGE_KEYS.draftOnly, false))
    coverFallbackCb.checked = toBool(await getStoredValue(STORAGE_KEYS.coverFallback, false))
  })

  visibilitySelect.addEventListener('change', (e) => {
    setStoredValue(STORAGE_KEYS.visibility, getAllowedVisibility(e.target.value))
  })
  draftOnlyCb.addEventListener('change', (e) => setStoredValue(STORAGE_KEYS.draftOnly, !!e.target.checked))
  coverFallbackCb.addEventListener('change', (e) => setStoredValue(STORAGE_KEYS.coverFallback, !!e.target.checked))

  // 标题栏拖拽移动（忽略最小化按钮；拖动时清掉 right 改用 left/top，并限制在视口内）
  const header = document.getElementById('bili-helper-header')
  header.addEventListener('pointerdown', (e) => {
    if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return
    if (e.button !== undefined && e.button !== 0) return
    const rect = panel.getBoundingClientRect()
    const offsetX = e.clientX - rect.left
    const offsetY = e.clientY - rect.top
    let moved = false

    const onMove = (ev) => {
      const dx = Math.abs(ev.clientX - e.clientX)
      const dy = Math.abs(ev.clientY - e.clientY)
      if (!moved && dx < 3 && dy < 3) return
      moved = true
      panel.style.right = 'auto'
      const maxLeft = Math.max(0, (window.innerWidth || 1200) - rect.width)
      const maxTop = Math.max(0, (window.innerHeight || 800) - 48)
      const left = Math.min(maxLeft, Math.max(0, ev.clientX - offsetX))
      const top = Math.min(maxTop, Math.max(0, ev.clientY - offsetY))
      panel.style.left = `${left}px`
      panel.style.top = `${top}px`
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  })

  // 最小化/展开
  let minimized = false
  document.getElementById('bili-helper-min').addEventListener('click', () => {
    minimized = !minimized
    const body = document.getElementById('bili-helper-body')
    body.style.display = minimized ? 'none' : 'block'
    document.getElementById('bili-helper-min').textContent = minimized ? '+' : '—'
  })

  // 复制错误包
  document.getElementById('bili-helper-copy-report').addEventListener('click', async () => {
    const btn = document.getElementById('bili-helper-copy-report')
    const reports = await loadErrorReports()
    if (!reports.length) {
      btn.textContent = '暂无错误报告'
      setTimeout(() => { btn.textContent = COPY_BTN_DEFAULT }, 1500)
      return
    }
    const md = formatReportMarkdown(reports[reports.length - 1])
    try {
      await navigator.clipboard.writeText(md)
      btn.textContent = '✅ 已复制，粘贴给 AI 即可'
    } catch (e) {
      try {
        const ta = document.createElement('textarea')
        ta.value = md
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(ta)
        btn.textContent = ok ? '✅ 已复制（兜底方式）' : '⚠️ 复制失败，请手动复制日志'
      } catch (e2) {
        btn.textContent = '⚠️ 复制失败'
      }
    }
    setTimeout(() => { btn.textContent = COPY_BTN_DEFAULT }, 2500)
  })

  // 显示最近一份错误报告的时间戳（异步读 chrome.storage.local）
  const updateReportTs = async () => {
    const tsEl = document.getElementById('bili-helper-report-ts')
    if (!tsEl) return
    const reports = await loadErrorReports()
    const last = reports.length ? reports[reports.length - 1] : null
    if (last && last.time) {
      tsEl.textContent = `最近错误: ${String(last.time).replace(/:\d{2}$/, '')}`
      tsEl.title = last.time
    } else {
      tsEl.textContent = '暂无错误记录'
    }
  }
  updateReportTs()

  stopBtn.addEventListener('click', () => {
    stopActiveBatch()
    stopBtn.disabled = true
    stopBtn.textContent = '正在停止...'
    appendLogLine(document.getElementById('bili-helper-log-content'), '已请求停止后续任务（当前步骤将在安全检查点退出）')
  })

  const startClickHandler = async () => {
    const files = Array.from(document.getElementById('bili-helper-files').files)
    if (files.length === 0) return
    logBuffer.length = 0
    startBtn.disabled = true
    startBtn.textContent = '上传中...'
    stopBtn.style.display = 'block'
    stopBtn.disabled = false
    stopBtn.textContent = '停止后续任务'

    const logDiv = document.getElementById('bili-helper-log')
    const logContent = document.getElementById('bili-helper-log-content')
    logDiv.style.display = 'block'
    logContent.textContent = ''

    const onLog = (msg) => {
      appendLogLine(logContent, msg, MAX_LOG_BUFFER)
      logBuffer.push(msg)
      if (logBuffer.length > MAX_LOG_BUFFER) logBuffer.shift()
    }
    onLog(`B站投稿助手 ${BUILD_TAG}`)

    setIsUploading(true)
    try {
      const visText = getAllowedVisibility(visibilitySelect.value)
      const summary = await batchUpload(files, onLog, visText, {
        draftOnly: draftOnlyCb.checked,
        allowCoverFallback: coverFallbackCb.checked
      })
      startBtn.textContent = summary && summary.failed > 0
        ? `失败/未执行 ${summary.failed} 个，请查看日志`
        : '全部完成'
    } catch (err) {
      recordError(err)
      onLog(`错误: ${err.message}`)
      startBtn.textContent = '出错，请重试'
    } finally {
      setIsUploading(false)
      startBtn.disabled = false
      stopBtn.style.display = 'none'
      setTimeout(updateReportTs, 300)
    }
  }

  // 文件选择（change 时确保 startBtn 只绑定一次 handler）
  startBtn.addEventListener('click', startClickHandler)
  document.getElementById('bili-helper-files').addEventListener('change', (e) => {
    const files = Array.from(e.target.files)
    if (files.length === 0) return

    document.getElementById('bili-helper-file-list').style.display = 'block'
    document.getElementById('bili-helper-count').textContent = `已选择 ${files.length} 个视频文件`

    const preview = document.getElementById('bili-helper-files-preview')
    preview.innerHTML = ''
    files.forEach((f, i) => {
      const div = document.createElement('div')
      div.className = 'bili-helper-file-item'
      div.textContent = `${i + 1}. ${f.name} (${(f.size / 1024 / 1024).toFixed(1)}MB)`
      div.title = `标题: ${parseTitle(f.name)}`
      preview.appendChild(div)
    })
  })
}
