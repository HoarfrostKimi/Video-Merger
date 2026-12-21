// httpUtils.ts - HTTP 工具：Range 请求解析（手机端视频预览 / 插件文件服务共用）

export interface ParsedRange {
  start: number
  end: number
}

/**
 * 解析单区间 Range 请求头。
 * - 无头 → null（返回整个文件）
 * - 合法 → { start, end }（end 钳制到 fileSize-1；支持 bytes=s-e / bytes=s- / bytes=-N 后缀区间）
 * - 非法（NaN、越界、end<start、多区间、空文件）→ 'invalid'（调用方应回 416）
 */
export function parseRange(header: string | undefined, fileSize: number): ParsedRange | null | 'invalid' {
  if (!header) return null
  const m = header.match(/^bytes=(\d*)-(\d*)$/)
  if (!m || fileSize <= 0) return 'invalid'
  const [, sRaw, eRaw] = m
  if (sRaw === '' && eRaw === '') return 'invalid'

  let start: number
  let end: number
  if (sRaw === '') {
    // 后缀区间 bytes=-N：最后 N 个字节
    const n = parseInt(eRaw, 10)
    if (!Number.isFinite(n) || n <= 0) return 'invalid'
    start = Math.max(0, fileSize - n)
    end = fileSize - 1
  } else {
    start = parseInt(sRaw, 10)
    end = eRaw === '' ? fileSize - 1 : parseInt(eRaw, 10)
    if (!Number.isFinite(start) || !Number.isFinite(end)) return 'invalid'
    if (start < 0 || start >= fileSize || end < start) return 'invalid'
    end = Math.min(end, fileSize - 1)
  }
  return { start, end }
}