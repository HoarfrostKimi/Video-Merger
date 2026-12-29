// core/storage.js - 扩展隔离存储封装（优先 chrome.storage.local，页面脚本读不到；无 chrome API 时用内存兜底便于测试）

let memoryFallback = {}
let migrateChain = Promise.resolve()
const migratedKeys = new Set()

export function hasChromeStorage() {
  try {
    return typeof chrome !== 'undefined' && !!(chrome.storage && chrome.storage.local)
  } catch {
    return false
  }
}

export function getStoredValue(key, defaultValue = undefined) {
  if (hasChromeStorage()) {
    return new Promise((resolve) => {
      chrome.storage.local.get([key], (items) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          resolve(memoryFallback[key] !== undefined ? memoryFallback[key] : defaultValue)
          return
        }
        resolve(items && items[key] !== undefined ? items[key] : defaultValue)
      })
    })
  }
  return Promise.resolve(memoryFallback[key] !== undefined ? memoryFallback[key] : defaultValue)
}

export function setStoredValue(key, value) {
  memoryFallback[key] = value
  if (hasChromeStorage()) {
    return new Promise((resolve) => {
      chrome.storage.local.set({ [key]: value }, () => resolve())
    })
  }
  return Promise.resolve()
}

/** 把旧版存在页面 localStorage（B站同源可读）里的配置/错误报告一次性迁移到 chrome.storage.local 并清除 */
export function migrateLegacyLocalStorage(keys) {
  const pending = (Array.isArray(keys) ? keys : []).filter((k) => k && !migratedKeys.has(k))
  if (!pending.length) return migrateChain
  for (const k of pending) migratedKeys.add(k)
  migrateChain = migrateChain.then(async () => {
    if (!hasChromeStorage() || typeof localStorage === 'undefined') return
    for (const key of pending) {
      try {
        const raw = localStorage.getItem(key)
        if (raw === null) continue
        let parsed
        try { parsed = JSON.parse(raw) } catch { parsed = raw }
        const existing = await getStoredValue(key, undefined)
        if (existing === undefined) await setStoredValue(key, parsed)
        localStorage.removeItem(key)
      } catch { /* 忽略单个键迁移异常 */ }
    }
  }).catch(() => {})
  return migrateChain
}

export function getAllowedVisibility(raw) {
  return raw === '公开可见' || raw === '仅自己可见' || raw === '仅互关可见' ? raw : '仅自己可见'
}
