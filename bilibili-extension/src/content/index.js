// index.js - 入口：启动编排（构建产物为 IIFE 单文件 dist/content.js）
import { createPanel } from './ui/panel.js'
import { logBuffer, MAX_LOG_BUFFER, isUploading, recordError, setIsUploading } from './core/errorReport.js'
import { batchUpload } from './flow.js'
import { parseAndValidateAutoFiles, extractSafeFileName } from './core/autoFilesGuard.js'

(function () {
  'use strict'

  // 防止重复注入
  if (document.getElementById('bili-helper-panel')) return

  createPanel()
  console.log('[B站投稿助手] 面板已注入')

  // 页面可见性检测：后台/最小化标签页会被浏览器节流，导致投稿流程卡住或点击无效
  let hiddenSince = null
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenSince = Date.now()
    } else if (hiddenSince) {
      const seconds = Math.round((Date.now() - hiddenSince) / 1000)
      // 只有任务运行中且隐藏超过 2s 才提示，避免挂机/快速切标签误报
      if (isUploading && seconds >= 2) {
        const msg = `⚠️ 页面曾被隐藏 ${seconds}s，期间浏览器可能节流了投稿流程，请确认投稿状态`
        logBuffer.push(msg)
        if (logBuffer.length > MAX_LOG_BUFFER) logBuffer.shift()
        const content = document.getElementById('bili-helper-log-content')
        if (content) {
          content.textContent += msg + '\n'
          content.scrollTop = content.scrollHeight
        }
        console.log('[B站投稿助手]', msg)
      }
      hiddenSince = null
    }
  })

  // 检测 URL 参数，自动开始上传（来自视频合并 app 的联动）
  const urlParams = new URLSearchParams(window.location.search)
  const autoFilesParam = urlParams.get('autoFiles')
  if (autoFilesParam) {
    // 立即清除 URL 中的 autoFiles 参数，防止刷新页面后重复投稿
    urlParams.delete('autoFiles')
    const newSearch = urlParams.toString()
    history.replaceState(null, '', location.pathname + (newSearch ? '?' + newSearch : '') + location.hash)

    // 不再二次 decodeURIComponent：URLSearchParams.get('autoFiles') 已经解码一层。
    // 安全门：只接受本 App fileServer 签发的 127.0.0.1 + 随机令牌 URL，拒绝任意公网/内网地址强制投稿。
    const guard = parseAndValidateAutoFiles(autoFilesParam)
    if (!guard.ok) {
      console.warn('[B站投稿助手] 已拒绝未授权的 autoFiles 自动上传请求:', guard.reason)
      const logDiv = document.getElementById('bili-helper-log')
      const logContent = document.getElementById('bili-helper-log-content')
      if (logDiv) logDiv.style.display = 'block'
      if (logContent) logContent.textContent = '已拒绝非本 App 签发的自动上传链接：' + guard.reason + '\n'
      return
    }

    const { fileUrls, origin: fileServerOrigin, doneToken } = guard
    console.log('[B站投稿助手] 检测到本 App 的自动上传参数，文件数:', fileUrls.length)

    // 延迟执行，等页面完全加载
    setTimeout(async () => {
      logBuffer.length = 0
      const logDiv = document.getElementById('bili-helper-log')
      const logContent = document.getElementById('bili-helper-log-content')
      if (logDiv) logDiv.style.display = 'block'

      const onLog = (msg) => {
        if (logContent) {
          logBuffer.push(msg)
          if (logBuffer.length > MAX_LOG_BUFFER) logBuffer.shift()
          logContent.textContent += msg + '\n'
          logContent.scrollTop = logContent.scrollHeight
        }
        console.log('[B站投稿助手]', msg)
      }

      onLog('收到视频合并app的自动上传指令（已通过来源与令牌校验）...')

      setIsUploading(true)
      try {
        // 从本地服务器下载文件（URL 携带每文件下载 token）
        const files = []
        for (let i = 0; i < fileUrls.length; i++) {
          onLog(`正在获取第 ${i + 1}/${fileUrls.length} 个视频...`)
          const resp = await fetch(fileUrls[i])
          if (!resp.ok) throw new Error(`下载失败: ${resp.status}`)
          const blob = await resp.blob()
          const fileName = extractSafeFileName(fileUrls[i], i)
          files.push(new File([blob], fileName, { type: 'video/mp4' }))
          onLog(`已获取: ${fileName} (${(blob.size / 1024 / 1024).toFixed(1)}MB)`)
        }

        onLog(`共获取 ${files.length} 个视频，开始自动上传...`)
        onLog('')

        const visText = document.getElementById('bili-helper-visibility').value
        const summary = await batchUpload(files, onLog, visText)

        if (summary && summary.failed === 0 && summary.succeeded === files.length) {
          onLog('')
          onLog('===== 全部处理完成 =====')
          // 只有全部成功才发送带一次性批次令牌的完成信号
          try {
            const signalResp = await fetch(
              fileServerOrigin + '/?signal=done&token=' + encodeURIComponent(doneToken)
            )
            if (signalResp.ok) onLog('已通知 App 投稿完成')
            else onLog('通知 App 完成信号被拒绝（令牌已失效或服务已重启），请手动确认投稿结果')
          } catch (e) {
            console.log('[B站投稿助手] 发送完成信号失败:', e)
          }
        } else {
          onLog('')
          onLog(`⚠️ 本批有 ${summary ? summary.failed : files.length} 个视频未确认成功，未发送完成信号，App 不会自动关闭`)
        }
      } catch (err) {
        recordError(err)
        onLog(`错误: ${err.message}`)
      } finally {
        setIsUploading(false)
      }
    }, 800)
  }
})()
