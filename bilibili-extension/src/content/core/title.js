// core/title.js - 标题解析纯函数（不依赖 DOM；与主进程 uploader.ts 的 parseTitle 由单测对齐防漂移）

const VIDEO_EXT_RE = /\.(?:mp4|flv|mkv|avi|mov|webm|blv|m4s)$/i

function limitTitle(text, max = 80) {
  return Array.from(text || '').slice(0, max).join('')
}

/** 从文件名提取核心标题（去扩展名、前后日期、合并版与尾部 _HHMMSS 场次时间），上限 80 字 */
export function cleanTitle(fileName) {
  const name = String(fileName || '').replace(VIDEO_EXT_RE, '')
  let title = name.replace(/^(?:\d{4}[-_]\d{2}[-_]\d{2})\s*[_\s]*/, '').trim()
  for (let round = 0; round < 4; round++) {
    const before = title
    title = title
      .replace(/(?:\s*_*\s*合并版)+$/g, '')
      .replace(/\s*_\s*\d{6}$/, '')
      .replace(/\s*_?\s*\d{4}[-_]\d{2}[-_]\d{2}$/, '')
      .replace(/[\s_]+$/g, '')
      .trim()
    if (title === before) break
  }
  return limitTitle(title || name)
}

/** 从文件名解析投稿标题：保留文件名里的日期并前置，最长 80 字 */
export function parseTitle(fileName) {
  const name = String(fileName || '').replace(VIDEO_EXT_RE, '')
  const dateMatch = name.match(/(\d{4})[-_](\d{2})[-_](\d{2})/)
  const title = cleanTitle(fileName)
  const raw = dateMatch && title !== name ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]} ${title}` : title
  return limitTitle(raw)
}
