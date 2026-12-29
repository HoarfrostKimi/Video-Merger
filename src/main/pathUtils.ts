// pathUtils.ts - 路径安全校验：删除 / 合并输出 / 文件服务只允许触碰配置目录内的文件

import { resolve, relative, isAbsolute } from 'path'

/** 文件名是否为合法的纯 .mp4 文件名（排除空串、'.'、'..'、路径分隔符与目录本身） */
export function isSafeMp4FileName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !/[\\/]/.test(name) &&
    /\.mp4$/i.test(name)
  )
}

/** p 是否等于或位于 bases 中某个目录之内（openDirectory 允许打开目录本身或其子目录） */
export function isPathEqualOrUnderBases(p: unknown, bases: Array<string | undefined>): boolean {
  if (!p || typeof p !== 'string') return false
  const abs = resolve(p)
  return bases.some((base) => {
    if (!base || typeof base !== 'string') return false
    const rel = relative(resolve(base), abs)
    return !rel.startsWith('..') && !isAbsolute(rel)
  })
}

/**
 * p 是否严格位于 bases 中某个目录之内（不含目录本身）。
 * 防止 IPC / HTTP 传入 `..` 或任意绝对路径越权删除、覆盖、读取磁盘其他位置。
 * path.relative 在 Windows 上大小写不敏感，与文件系统语义一致。
 */
export function isPathUnderBases(p: string, bases: Array<string | undefined>): boolean {
  if (!p || typeof p !== 'string') return false
  const abs = resolve(p)
  return bases.some((base) => {
    if (!base) return false
    const rel = relative(resolve(base), abs)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  })
}