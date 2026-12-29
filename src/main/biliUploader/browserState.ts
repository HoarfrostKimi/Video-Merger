// browserState.ts - 浏览器 Local State 安全修改（仅 App 自有独立 profile，原子写入）
import {
  existsSync, mkdirSync, readFileSync, writeFileSync,
  renameSync, copyFileSync, unlinkSync
} from 'fs'
import { join, resolve } from 'path'

export const OWNED_PROFILE_DIRNAME = 'bili-profile'

/**
 * 仅允许修改 App 自有的 <appUserDataRoot>/bili-profile/Local State。
 * - 自定义 biliProfileDir（尤其日常 Chrome/Edge User Data）一律拒绝，不动 os_crypt 等密钥字段；
 * - JSON 解析失败（半截写入等）或根值非对象 → 直接返回 false，绝不覆写原文件；
 * - 写入前留一份 .vm-bak 备份，并通过同目录临时文件 rename 原子替换。
 */
export function enableBackgroundMode(userDataDir: string, appUserDataRoot?: string): boolean {
  try {
    if (!userDataDir || !appUserDataRoot) return false
    const expectedDir = resolve(join(appUserDataRoot, OWNED_PROFILE_DIRNAME))
    if (resolve(userDataDir).toLowerCase() !== expectedDir.toLowerCase()) return false

    if (!existsSync(userDataDir)) mkdirSync(userDataDir, { recursive: true })
    const file = join(userDataDir, 'Local State')
    let state: Record<string, unknown> = {}
    const hadExisting = existsSync(file)

    if (hadExisting) {
      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        // 解析失败绝不写回，避免清空 os_crypt.encrypted_key 等导致 Cookie/密码永久不可解密
        return false
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
      state = parsed as Record<string, unknown>
    }

    const bg = state.background_mode
    if (bg && typeof bg === 'object' && !Array.isArray(bg) && (bg as Record<string, unknown>).enabled === true) {
      return true
    }

    const nextBg = bg && typeof bg === 'object' && !Array.isArray(bg) ? { ...(bg as Record<string, unknown>) } : {}
    nextBg.enabled = true
    const nextState = { ...state, background_mode: nextBg }

    if (hadExisting) {
      try {
        copyFileSync(file, file + '.vm-bak')
      } catch {
        return false // 备份失败则不冒险写密钥文件
      }
    }

    const tmpPath = file + `.vm-${process.pid}-${Date.now()}.tmp`
    try {
      writeFileSync(tmpPath, JSON.stringify(nextState), 'utf-8')
      renameSync(tmpPath, file)
      return true
    } catch {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath) } catch { /* ignore */ }
      return false
    }
  } catch {
    return false
  }
}
