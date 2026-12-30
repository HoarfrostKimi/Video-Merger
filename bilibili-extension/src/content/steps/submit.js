// steps/submit.js - Step 7: 点击「立即投稿」（隐私/防重红线版）
import { waitFor } from '../core/wait.js'
import { findButtonByText } from '../core/find.js'
import { BUTTON_LABELS, SELECTORS, TIMEOUTS } from '../config.js'

const isDisabled = (btn) => {
  if (!btn) return true
  if (btn.disabled) return true
  if (btn.getAttribute('aria-disabled') === 'true') return true
  const cls = btn.className || ''
  return typeof cls === 'string' && /disabled/.test(cls)
}

/**
 * 正向提交证据（纯读 DOM/URL）：
 * 只认 B 站受理后的明确状态，绝不把「按钮禁用」或「按钮消失」单独当成投稿成功。
 */
export function checkSubmitEvidence() {
  const txt = (typeof document !== 'undefined' && document.body && document.body.innerText) || ''
  if (/等待视频上传.{0,8}自动提交/.test(txt.replace(/\s+/g, ''))) return { how: 'waitAuto' }
  if (typeof location !== 'undefined' && location.href && location.href.indexOf('/platform/upload/video/frame') < 0) {
    return { how: 'urlChanged' }
  }
  if (/投稿成功|投递成功|投稿完成|投递完成|稿件已提交|提交成功/.test(txt)) return { how: 'successText' }
  if (/投稿中|正在提交/.test(txt)) return { how: 'submittingText' }
  return null
}

function findVisibleMessageBox() {
  if (typeof document === 'undefined') return null
  for (const el of document.querySelectorAll(SELECTORS.messageBox)) {
    const r = el.getBoundingClientRect()
    const s = window.getComputedStyle(el)
    if (r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden') return el
  }
  return null
}

/**
 * Step 7: 点击「立即投稿」
 * - 按钮一直不可用/找不到 → 抛错中止该视频（不静默当成功）
 * - 点击后只认正信号 → 未确认时不盲目点第二次（防重复投稿），抛错让上层标记失败
 */
export async function stepSubmit(onLog) {
  onLog('准备提交稿件...')

  const MAX_WAIT = TIMEOUTS.submitWait
  const submitBtn = await waitFor(() => {
    const btn = findButtonByText(BUTTON_LABELS.submit)
    if (!btn || isDisabled(btn)) return null
    return btn
  }, MAX_WAIT, 1000)

  if (!submitBtn) {
    const exists = findButtonByText(BUTTON_LABELS.submit)
    if (exists) {
      throw new Error(`「立即投稿」按钮 ${MAX_WAIT / 1000}s 内始终禁用（上传/封面或必填项未完成），已中止该视频投稿`)
    }
    throw new Error('未找到「立即投稿」按钮，已中止该视频投稿')
  }

  submitBtn.click()
  onLog('已点击「立即投稿」，等待提交生效信号...')

  const confirmed = await waitFor(() => {
    const ev = checkSubmitEvidence()
    return ev ? ev : null
  }, TIMEOUTS.submitVerify, 500)

  if (confirmed) {
    onLog(`投稿请求已被受理（确认信号: ${confirmed.how}）`)
    return
  }

  // 若出现可见二次确认弹窗：明确报错交人工，不当作成功也不盲点
  if (findVisibleMessageBox()) {
    throw new Error('出现二次确认弹窗，需人工确认，本次不视为自动投稿成功（未自动重试）')
  }

  throw new Error('点击「立即投稿」后未拿到明确提交信号，已停止自动重试以防重复投稿，请人工核对页面状态')
}
