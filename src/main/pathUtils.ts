// pathUtils.ts - 路径安全校验：删除 / 合并输出 / 文件服务只允许触碰配置目录内的文件

import { resolve, relative, isAbsolute } from 'path'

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