// index.js - 入口：启动编排（构建产物为 IIFE 单文件 dist/content.js）
import { createPanel } from './ui/panel.js'
import { logBuffer, MAX_LOG_BUFFER, isUploading, recordError, setIsUploading, appendLogLine } from './core/errorReport.js'
import { batchUpload } from './flow.js'
import { parseAndValidateAutoFiles, extractSafeFileName } from './core/autoFilesGuard.js'
import { getStoredValue, getAllowedVisibility, migrateLegacyLocalStorage } from './core/storage.js'
import { downloadFileWithProgress } from './core/download.js'
import { STORAGE_KEYS } from './config.js'

(function () {
  'use strict'

  // 防止重复注入
  if (document.getElementById('bili-helper-panel')) return

  createPanel()
  console.log('[B站投稿助手] 面板已注入')

  const toBool = (v) => v === true || v === 'true'

  // 页面可见性检测：后台/最小化标签页会被浏览器节流，导致投稿流程卡住或点击无效
  let hiddenSince = null
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenSince = Date.now()
    } else if (hiddenSince) {
      const seconds = Math.round((Date.now() - hiddenSince) / 1000)
      if (isUploading && seconds >= 2) {
        const msg = `⚠️ 页面曾被隐藏 ${seconds}s，期间浏览器可能节流了投稿流程，请确认投稿状态`
        logBuffer.push(msg)
        if (logBuffer.length > MAX_LOG_BUFFER) logBuffer.shift()
        appendLogLine(document.getElementById('bili-helper-log-content'), msg)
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
        appendLogLine(logContent, msg)
        logBuffer.push(msg)
        if (logBuffer.length > MAX_LOG_BUFFER) logBuffer.shift()
        console.log('[B站投稿助手]', msg)
      }

      onLog('收到视频合并app的自动上传指令（已通过来源与令牌校验）...')

      setIsUploading(true)
      try {
        await migrateLegacyLocalStorage(Object.values(STORAGE_KEYS))
        // 可见范围以 chrome.storage.local 为准并过白名单（不直接裸信 DOM）
        const visText = getAllowedVisibility(await getStoredValue(STORAGE_KEYS.visibility, '仅自己可见'))
        const draftOnly = toBool(await getStoredValue(STORAGE_KEYS.draftOnly, false))
        const allowCoverFallback = toBool(await getStoredValue(STORAGE_KEYS.coverFallback, false))

        // 惰性下载队列：轮到哪个文件才下载哪个（下载一个→上传一个），不在内存中同时囤积整批 Blob
        const lazyItems = fileUrls.map((url, i) => {
          const fileName = extractSafeFileName(url, i)
          return {
            name: fileName,
            load: (signal) => {
              onLog(`正在下载第 ${i + 1}/${fileUrls.length} 个视频: ${fileName}`)
              return downloadFileWithProgress(url, fileName, onLog, signal)
            }
          }
        })

        onLog(`共 ${lazyItems.length} 个视频待处理（按需逐个下载），可见范围：${visText}`)
        onLog('')

        const summary = await batchUpload(lazyItems, onLog, visText, { draftOnly, allowCoverFallback })

        if (summary && summary.failed === 0 && summary.succeeded === lazyItems.length) {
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
          onLog(`⚠️ 本批有 ${summary ? summary.failed : lazyItems.length} 个视频未确认成功，未发送完成信号，App 不会自动关闭`)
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
