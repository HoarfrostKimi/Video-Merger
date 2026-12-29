// core/download.js - 从本 App fileServer 流式下载视频（按块收集、按进度打日志、支持 signal 取消）

/**
 * @param {string} url 下载地址（携带随机 fileId/downloadToken）
 * @param {string} name 安全文件名
 * @param {(msg: string) => void} [onLog]
 * @param {AbortSignal} [signal]
 * @param {typeof fetch} [fetchImpl] 测试可注入 fetch
 */
export async function downloadFileWithProgress(url, name, onLog = () => {}, signal, fetchImpl) {
  const doFetch = fetchImpl || ((u, init) => fetch(u, init))
  const resp = await doFetch(url, { signal })
  if (!resp.ok) throw new Error(`下载失败: HTTP ${resp.status}`)

  const header = (k) => (resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get(k) : null)
  const total = Number(header('content-length')) || 0
  const rawType = header('content-type') || ''
  const mime = rawType.includes('video/') ? rawType : 'video/mp4'

  // 兜底：无 ReadableStream 的环境退化为 blob
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    onLog('正在读取视频文件...')
    const blob = await resp.blob()
    if (signal && signal.aborted) throw new Error('下载已手动取消')
    onLog(`已获取: ${name} (${(blob.size / 1048576).toFixed(1)}MB)`)
    return new File([blob], name, { type: 'video/mp4' })
  }

  const reader = resp.body.getReader()
  const chunks = []
  let received = 0
  let nextPct = 10
  let nextMb = 32
  try {
    for (;;) {
      if (signal && signal.aborted) {
        try { await reader.cancel() } catch { /* 忽略取消异常 */ }
        throw new Error('下载已手动取消')
      }
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength) {
        chunks.push(value)
        received += value.byteLength
        if (total > 0) {
          const pct = Math.floor((received / total) * 100)
          if (pct >= nextPct) {
            onLog(`下载进度: ${Math.min(100, pct)}% (${(received / 1048576).toFixed(1)}/${(total / 1048576).toFixed(1)}MB)`)
            while (nextPct <= pct) nextPct += 10
          }
        } else if (received / 1048576 >= nextMb) {
          onLog(`已下载 ${(received / 1048576).toFixed(1)}MB...`)
          while (received / 1048576 >= nextMb) nextMb += 32
        }
      }
    }
  } finally {
    try { reader.releaseLock() } catch { /* 忽略释放异常 */ }
  }
  if (!received) throw new Error('下载内容为空（0 字节）')
  onLog(`已获取: ${name} (${(received / 1048576).toFixed(1)}MB)`)
  return new File(chunks, name, { type: mime })
}
