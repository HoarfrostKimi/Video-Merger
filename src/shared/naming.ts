// naming.ts - 合并输出文件基础名统一生成（桌面 / 手机端 / 定时任务共用，主进程与渲染进程均可导入）

/** 清洗 Windows 非法字符、控制字符、末尾点/空格，并限制长度 */
export function sanitizeFileNamePart(input: unknown, maxLen = 100): string {
  const raw = typeof input === 'string' ? input : ''
  const cleaned = raw
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
  const safe = cleaned || '未命名'
  return safe.length > maxLen ? safe.slice(0, maxLen) : safe
}

/**
 * 统一输出基础名（不含 .mp4）：标题_YYYY-MM-DD_HHMMSS。
 * startTimestamp 仅在 >0 且可解析为有效日期时附加 _HHMMSS（修掉 0 在 GMT+8 变成 _080000 的问题）。
 */
export function genSessionBaseName(opts: { title: string; date: string; startTimestamp?: number }): string {
  const title = sanitizeFileNamePart(opts.title || '未命名', 100)
  const datePart = /^\d{4}-\d{2}-\d{2}$/.test(opts.date || '')
    ? opts.date
    : sanitizeFileNamePart(opts.date || '未知日期', 20)
  const ts = opts.startTimestamp
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    const d = new Date(ts)
    if (!Number.isNaN(d.getTime())) {
      const pad = (n: number): string => String(n).padStart(2, '0')
      return `${title}_${datePart}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    }
  }
  return `${title}_${datePart}`
}
