// flow.js - 主流程编排：uploadAndSubmit / batchUpload
import { sleep, waitFor, waitForElement, waitForElementByText } from './core/wait.js'
import { findButtonByText, findCardByText, toClickable } from './core/find.js'
import { parseTitle } from './core/title.js'
import { runStep, recordError, setCurrentStep } from './core/errorReport.js'
import { stepUploadFile } from './steps/upload.js'
import { stepWaitForForm, stepSetTitle, stepSetDeclaration, stepSetVisibility } from './steps/form.js'
import { stepSetCover } from './steps/cover.js'
import { stepSubmit } from './steps/submit.js'
import { dismissDraftRecoveryPrompt, waitRiskCaptchaIfPresent } from './steps/safety.js'
import { BUTTON_LABELS, SELECTORS, TIMEOUTS, VIDEO_EXTENSIONS } from './config.js'

let activeBatchController = null

/** 停止当前正在跑的批次（作用于手动上传与 App 联动上传，正在执行的步骤收到 signal 后尽快退出） */
export function stopActiveBatch() {
  if (activeBatchController) activeBatchController.abort()
}

function normalizeBatchOpts(opts) {
  if (opts && typeof opts.aborted === 'boolean' && typeof opts.addEventListener === 'function') {
    return { signal: opts }
  }
  return opts && typeof opts === 'object' ? opts : {}
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw new Error('已手动停止任务（取消信号生效）')
}

function findAddPartButton() {
  const labels = BUTTON_LABELS.addPart || []
  for (const label of labels) {
    const btn = findButtonByText(label)
    if (btn) return btn
  }
  return null
}

function isVideoInput(inp) {
  if (!inp) return false
  if (inp.closest && inp.closest('#bili-helper-panel')) return false
  const accept = (inp.getAttribute('accept') || '').toLowerCase()
  return VIDEO_EXTENSIONS.some((ext) => accept.includes(ext)) || accept.includes('video')
}

/**
 * 上传并自动投稿一个视频（第一个视频入口）
 * opts: { signal, draftOnly, allowCoverFallback }
 */
export async function uploadAndSubmit(file, onLog, targetText, opts = {}) {
  const options = normalizeBatchOpts(opts)
  const signal = options.signal
  const title = parseTitle(file.name)
  onLog(`视频: ${file.name}`)
  onLog(`解析标题: ${title}`)
  onLog('')

  let fileOnPage = false
  try {
    throwIfAborted(signal)
    await dismissDraftRecoveryPrompt(onLog)
    throwIfAborted(signal)

    // Step 1: 上传文件（此后文件已进入页面队列，若后续失败不再盲加下一个，避免串稿）
    await runStep('stepUploadFile', stepUploadFile, file, onLog)
    fileOnPage = true

    // Step 2: 等待表单加载
    await runStep('stepWaitForForm', stepWaitForForm, onLog)
    await waitRiskCaptchaIfPresent(onLog)
    throwIfAborted(signal)

    // Step 3: 填写标题
    await runStep('stepSetTitle', stepSetTitle, title, onLog)

    // Step 4: 设置创作声明
    await runStep('stepSetDeclaration', stepSetDeclaration, onLog)

    // Step 5: 设置可见范围
    await runStep('stepSetVisibility', stepSetVisibility, onLog, targetText)

    // Step 6: 设置封面
    await runStep('stepSetCover', stepSetCover, file, onLog, { allowSystemFallback: !!options.allowCoverFallback })

    await waitRiskCaptchaIfPresent(onLog)
    throwIfAborted(signal)

    // Step 7: 提交（仅草稿模式下跳过）
    if (options.draftOnly) {
      onLog('仅草稿模式：表单与封面已完成，跳过「立即投稿」（请人工核对后手动投稿）')
    } else {
      await runStep('stepSubmit', stepSubmit, onLog)
    }
  } catch (err) {
    if (fileOnPage && err && typeof err === 'object') err.biliFileOnPage = true
    throw err
  }

  onLog('')
  onLog(`《${title}》${options.draftOnly ? '草稿准备完成（未自动点击投稿）' : '处理完成'}`)
  return { title, success: true, draftOnly: !!options.draftOnly }
}

/**
 * 批量上传：支持 File 实例或惰性对象 { name, load: () => Promise<File> }（下载一个投一个，避免整批 Blob 驻留内存）。
 * 第 4 参 opts 可传 AbortSignal 或 { signal, draftOnly, allowCoverFallback }。
 */
export async function batchUpload(files, onLog, targetText, opts) {
  const options = normalizeBatchOpts(opts)
  const list = Array.isArray(files) ? files : []
  const total = list.length

  // 公开可见属于敏感操作：批次开头统一确认一次，拒绝或环境不支持确认时直接失败关闭
  if (targetText === '公开可见') {
    const ok = typeof window !== 'undefined' && typeof window.confirm === 'function'
      ? window.confirm(`本批次可见范围为「公开可见」（共 ${total} 个），确认公开发布吗？`)
      : false
    if (!ok) {
      onLog('已取消「公开可见」确认，本批次未执行任何上传')
      const results = list.map((item) => ({
        name: (item && item.name) || '未知文件',
        ok: false,
        error: '用户取消公开可见确认'
      }))
      return { total, succeeded: 0, failed: total, failures: results, results }
    }
  }

  const controller = new AbortController()
  const signal = controller.signal
  const externalSignal = options.signal
  const onExternalAbort = () => controller.abort()
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort()
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  activeBatchController = controller

  onLog('提示: 投稿期间请保持本页面可见，最小化窗口会导致浏览器节流、提交可能卡住')
  if (options.draftOnly) onLog('当前模式：仅准备草稿（不自动点击「立即投稿」）')

  const results = []
  let stopReason = ''

  try {
    for (let i = 0; i < list.length; i++) {
      const item = list[i]
      const itemName = (item && item.name) || `第${i + 1}个文件`

      if (signal.aborted) {
        stopReason = '已手动停止后续任务'
        break
      }

      setCurrentStep({ name: `batchUpload-第${i + 1}个`, source: '' })
      onLog(`===== 第 ${i + 1}/${total} 个视频 =====`)

      let file = null
      try {
        // 惰性加载：轮到当前任务才真正从本地 fileServer 下载
        file = item && typeof item.load === 'function' ? await item.load(signal) : item
        throwIfAborted(signal)
        if (!file || !file.name) throw new Error('文件加载结果无效（缺少 name）')
      } catch (err) {
        const msg = err && err.message ? err.message : String(err)
        recordError(err, { 批次: `第 ${i + 1}/${total} 个（下载）`, 文件: itemName })
        onLog(`第 ${i + 1} 个视频获取失败: ${msg}`)
        results.push({ name: itemName, ok: false, error: msg })
        if (signal.aborted) {
          stopReason = '已手动停止后续任务'
          break
        }
        continue
      }

      let fileOnPage = false
      try {
        if (i === 0) {
          await uploadAndSubmit(file, onLog, targetText, {
            signal,
            draftOnly: options.draftOnly,
            allowCoverFallback: options.allowCoverFallback
          })
        } else {
          await dismissDraftRecoveryPrompt(onLog)
          throwIfAborted(signal)
          onLog('查找添加视频/分P按钮...')
          const addPartBtn = await waitFor(() => findAddPartButton(), 10000, 500, signal)
          if (!addPartBtn) throw new Error(signal.aborted ? '已手动停止任务' : '未找到添加视频/分P按钮')
          throwIfAborted(signal)

          addPartBtn.click()
          onLog('已点击添加视频/分P，等待文件输入框...')

          try {
            await waitForElement(SELECTORS.bccUploadWrapper, 15000, signal)
          } catch (err) { /* wrapper 未出现或已取消，下面统一按取消/找不到处理 */ }
          throwIfAborted(signal)

          let fileInput = null
          const wrapperInputs = document.querySelectorAll(SELECTORS.bccUploadWrapper)
          for (const inp of wrapperInputs) {
            if (isVideoInput(inp)) { fileInput = inp; break }
          }
          if (!fileInput) {
            const allInputs = document.querySelectorAll('input[type="file"]')
            for (const inp of allInputs) {
              if (isVideoInput(inp)) { fileInput = inp; break }
            }
          }
          if (!fileInput) throw new Error('未找到视频文件输入框')

          onLog(`找到视频输入框 (display=${window.getComputedStyle(fileInput).display})`)

          const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files').set
          const dt = new DataTransfer()
          dt.items.add(file)
          if (nativeSetter) nativeSetter.call(fileInput, dt.files)
          else fileInput.files = dt.files
          fileInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
          fileInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
          fileOnPage = true
          onLog('文件已设置，等待视频卡片出现...')

          const titleKeyword = file.name.replace(/\.[^./\\]+$/, '')
          await waitForElementByText(titleKeyword, TIMEOUTS.waitForFormEditor, signal)
          throwIfAborted(signal)
          onLog('视频卡片已出现在队列中')
          if (!(await sleep(TIMEOUTS.afterCardAppear, signal))) throw new Error('已手动停止任务')

          onLog('点击视频卡片...')
          const bestEl = findCardByText(titleKeyword, { maxTextLen: 200, minWidth: 100, minHeight: 30 })
          if (!bestEl) throw new Error(`未能点击视频卡片: ${titleKeyword}`)

          const clickable = toClickable(bestEl)
          if (clickable && clickable !== bestEl) {
            onLog(`找到可点击父元素: ${clickable.tagName}`)
            const rect = clickable.getBoundingClientRect()
            clickable.dispatchEvent(new MouseEvent('click', {
              bubbles: true, cancelable: true, view: window,
              clientX: rect.left + rect.width / 2,
              clientY: rect.top + rect.height / 2
            }))
          } else {
            bestEl.click()
          }

          onLog('等待编辑页面加载...')
          await waitForElement(SELECTORS.titleAny.slice(0, 2), TIMEOUTS.waitForFormEditor, signal)
          throwIfAborted(signal)
          await sleep(TIMEOUTS.afterFormLoad, signal)
          throwIfAborted(signal)
          onLog('已进入编辑页面')

          await runStep('stepWaitForForm', stepWaitForForm, onLog)
          await waitRiskCaptchaIfPresent(onLog)
          // 注意：分P分支不填写标题——避免覆盖主稿件标题
          await runStep('stepSetDeclaration', stepSetDeclaration, onLog)
          await runStep('stepSetVisibility', stepSetVisibility, onLog, targetText)
          await runStep('stepSetCover', stepSetCover, file, onLog, { allowSystemFallback: !!options.allowCoverFallback })
          await waitRiskCaptchaIfPresent(onLog)
          throwIfAborted(signal)

          if (options.draftOnly) {
            onLog('仅草稿模式：表单与封面已完成，跳过「立即投稿」')
          } else {
            await runStep('stepSubmit', stepSubmit, onLog)
          }

          onLog('')
          onLog(`第 ${i + 1} 个视频${options.draftOnly ? '草稿准备完成' : '处理完成'}`)
        }
        results.push({ name: file.name, ok: true })
      } catch (err) {
        const msg = err && err.message ? err.message : String(err)
        fileOnPage = fileOnPage || !!(err && err.biliFileOnPage)
        recordError(err, { 批次: `第 ${i + 1}/${total} 个`, 文件: file.name })
        onLog(`第 ${i + 1} 个视频失败: ${msg}`)
        results.push({ name: file.name, ok: false, error: msg })
        if (signal.aborted) {
          stopReason = '已手动停止后续任务'
          break
        }
        if (fileOnPage) {
          stopReason = `第 ${i + 1} 个文件已进入页面队列后失败，为防止后续稿件串稿已中止本批次（请人工清理页面残留任务）`
          onLog(`⚠️ ${stopReason}`)
          break
        }
      }
    }
  } finally {
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
    if (activeBatchController === controller) activeBatchController = null
  }

  // 未执行的任务统一计入失败，保证 succeeded + failed === total 且绝不误发完成信号
  if (results.length < total) {
    const reason = stopReason || '已中止，未执行'
    for (let i = results.length; i < total; i++) {
      const item = list[i]
      const name = (item && item.name) || `第${i + 1}个文件`
      results.push({ name, ok: false, aborted: true, error: reason })
    }
  }

  const succeeded = results.filter((r) => r.ok).length
  const failed = total - succeeded
  if (failed === 0) {
    onLog('===== 全部处理完成（全部成功） =====')
  } else {
    onLog(`===== 批量处理结束：成功 ${succeeded}/${total}，失败/未执行 ${failed}（详见上方错误与错误包） =====`)
  }
  return {
    total,
    succeeded,
    failed,
    failures: results.filter((r) => !r.ok),
    results
  }
}
