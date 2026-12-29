// core/wait.js - 等待与延时工具（统一 clearTimeout + observer 收口，支持可选 AbortSignal 取消）
import { findCardByText } from './find.js'

/** 延时；支持 signal 提前唤醒返回 false（正常结束返回 true） */
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve(false)
    let timer = null
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(false)
    }
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 轮询等待某个条件成立，超时返回 null；传入 signal 被取消时也返回 null。
 */
export async function waitFor(condition, timeout = 8000, interval = 300, signal) {
  const start = Date.now()
  for (;;) {
    if (signal && signal.aborted) return null
    const res = condition()
    if (res) return res
    if (Date.now() - start >= timeout) return null
    const completed = await sleep(Math.min(interval, Math.max(0, timeout - (Date.now() - start))), signal)
    if (!completed) return null
  }
}

/** 等待元素出现（成功/超时/取消三个分支统一 clearTimeout 与 observer.disconnect） */
export function waitForElement(selectors, timeout = 30000, signal) {
  const selectorList = Array.isArray(selectors) ? selectors : [selectors]
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('等待已取消'))
    for (const sel of selectorList) {
      const el = document.querySelector(sel)
      if (el) return resolve(el)
    }

    let settled = false
    let timer = null
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      observer.disconnect()
      if (signal) signal.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => finish(() => reject(new Error('等待已取消')))

    const observer = new MutationObserver(() => {
      for (const sel of selectorList) {
        const el = document.querySelector(sel)
        if (el) return finish(() => resolve(el))
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    timer = setTimeout(() => finish(() => reject(new Error('等待元素超时'))), timeout)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** 等待 DOM 中出现包含指定文本的元素（同样完整清理定时器与监听器） */
export function waitForElementByText(keyword, timeout = 60000, signal) {
  const check = () => findCardByText(keyword, { maxTextLen: 200, minWidth: 100, minHeight: 30 })
  const existing = check()
  if (existing) return Promise.resolve(existing)

  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('等待已取消'))
    let settled = false
    let timer = null
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      obs.disconnect()
      if (signal) signal.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => finish(() => reject(new Error('等待已取消')))

    const obs = new MutationObserver(() => {
      const el = check()
      if (el) finish(() => resolve(el))
    })
    obs.observe(document.body, { childList: true, subtree: true })
    timer = setTimeout(() => finish(() => reject(new Error(`等待「${keyword}」超时`))), timeout)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}
