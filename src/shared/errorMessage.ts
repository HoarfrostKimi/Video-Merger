// errorMessage.ts - 把 unknown 异常安全地转成可展示文案（catch 收口统一走这里，替代在 catch 里显式标注 any 后直接取 message）
export function getErrorMessage(error: unknown, fallback = '未知错误'): string {
  if (typeof error === 'string') {
    const text = error.trim()
    if (text) return text
  } else if (error && typeof error === 'object' && 'message' in error) {
    const raw = (error as { message?: unknown }).message
    if (typeof raw === 'string' && raw.trim()) return raw.trim()
  }
  return fallback
}
