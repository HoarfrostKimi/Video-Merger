// config.ts - CDP 投稿器的配置解析（纯函数，可单测）

import { join } from 'path'

/** 投稿引擎 */
export type UploadEngine = 'extension' | 'cdp'

/** 默认可见范围：隐私优先，避免误公开 */
export const DEFAULT_VISIBILITY = '仅自己可见'

/** 允许的可见范围取值（B站投稿页实际文案） */
export const VISIBILITY_OPTIONS = ['公开可见', '仅自己可见', '仅互关可见'] as const

export const DEFAULT_DEBUG_PORT = 9333

/** 投稿相关的配置子集（与主进程 AppConfig 对应，避免循环依赖） */
export interface UploadConfigLike {
  uploadEngine?: UploadEngine | string
  uploadVisibility?: string
  biliBrowserPath?: string
  biliProfileDir?: string
  biliDebugPort?: number
}

/** CDP 方案的实际运行参数 */
export interface ResolvedCdpOptions {
  visibility: string
  browserPath?: string
  userDataDir?: string
  debugPort: number
  profileDirectory: string
}

/** 是否走 CDP 方案。只有显式写 'cdp' 才走，其余（含未配置）一律走旧扩展方案。 */
export function isCdpEngine(cfg: UploadConfigLike | null | undefined): boolean {
  return cfg?.uploadEngine === 'cdp'
}

/**
 * 把配置解析成运行参数。
 * @param cfg 主进程配置
 * @param userDataDir App 的 userData 目录，用于生成独立 profile 路径
 */
export function resolveCdpOptions(
  cfg: UploadConfigLike | null | undefined,
  userDataDir: string
): ResolvedCdpOptions {
  const c = cfg || {}

  // 可见范围：只接受白名单值，其余一律回落到隐私优先的默认值。
  // 防止配置里写了 B站不认的文案导致「找不到可见范围」而中止投稿。
  const visibility = (VISIBILITY_OPTIONS as readonly string[]).includes(c.uploadVisibility || '')
    ? (c.uploadVisibility as string)
    : DEFAULT_VISIBILITY

  // profile 目录：留空用独立目录，避免与用户正在运行的日常浏览器冲突
  // （Chrome/Edge 同一 user-data-dir 只允许一个实例）
  const userDataDirResolved = (c.biliProfileDir || '').trim() || join(userDataDir, 'bili-profile')

  const debugPort = Number.isInteger(c.biliDebugPort) && (c.biliDebugPort as number) > 0 && (c.biliDebugPort as number) < 65536
    ? (c.biliDebugPort as number)
    : DEFAULT_DEBUG_PORT

  return {
    visibility,
    browserPath: (c.biliBrowserPath || '').trim() || undefined,
    userDataDir: userDataDirResolved,
    debugPort,
    profileDirectory: 'Default',
  }
}
