// steps/safety.js - 扩展基础防线：草稿恢复弹窗拒绝与风控验证码人工等待（纯页面 DOM 实现）
import { sleep, waitFor } from '../core/wait.js'

const norm = (s) => (s || '').replace(/\s+/g, '')

function findButtonByLabels(labels) {
  const all = document.querySelectorAll('button, .bcc-button, [class*="btn"], [role="button"]')
  for (const el of all) {
    const t = norm(el.textContent)
    if (t.length > 8 || !labels.some((l) => t === l || t.includes(l))) continue
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) return el
  }
  return null
}

/** 若页面提示存在「未提交的视频」草稿恢复框，点击「不用了/放弃」从干净状态开始 */
export async function dismissDraftRecoveryPrompt(onLog = () => {}) {
  for (let round = 0; round < 3; round++) {
    const text = norm(document.body && document.body.innerText)
    if (text.indexOf('未提交的视频') < 0) {
      if (round > 0) return true
      await sleep(600)
      continue
    }
    const btn = findButtonByLabels(['不用了', '放弃', '不恢复'])
    if (!btn) return false
    onLog('检测到本地草稿恢复提示，点击「不用了」从干净页面开始')
    btn.click()
    await sleep(800)
  }
  return norm(document.body && document.body.innerText).indexOf('未提交的视频') < 0
}

function findVisibleCaptchaPanel() {
  const sels = '[class*="risk-captcha"]:not(body), [class*="geetest_panel"], [class*="captcha-container"], iframe[src*="captcha"]'
  for (const el of document.querySelectorAll(sels)) {
    const r = el.getBoundingClientRect()
    if (r.width > 100 && r.height > 100) return el
  }
  return null
}

/** 检测到 B站 风控验证码时暂停并等待人工完成（最长 10 分钟），绝不硬跑成后续选择器超时 */
export async function waitRiskCaptchaIfPresent(onLog = () => {}) {
  if (!findVisibleCaptchaPanel()) return true
  onLog('⚠️ 检测到 B站 风控验证码，请在投稿页面手动完成验证，程序会自动等待（最长 10 分钟）')
  const cleared = await waitFor(() => (findVisibleCaptchaPanel() ? null : true), 600000, 2000)
  if (!cleared) throw new Error('等待人工完成风控验证码超时（10 分钟），已中止当前任务')
  onLog('风控验证码已通过，继续执行')
  await sleep(1500)
  return true
}
