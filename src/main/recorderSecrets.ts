// recorderSecrets.ts - 录播 Cookie 密钥文件（userData/recorder/secrets.json）读写、迁移与 config.json/rooms.json 剥离
// 纯 Node（不依赖 electron）：主进程配置读写、旧 biliLive-tools 迁移与启动搬迁共用；引擎通过 --secrets 读取本文件。
// 规则：config.json 的 recorder.<platform>.cookie 与 rooms.json 的 rooms[].cookie 只保存空值，明文 Cookie 仅落 secrets.json。
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface RecorderSecrets {
  version: 1
  updatedAt?: number
  /** 平台级 Cookie：key 为平台配置键（bilibili/douyin/huya/douyu/xhs/tiktok） */
  platformCookies: Record<string, string>
  /** 房间级 Cookie：key 为 `${providerId}|${channelId}` */
  roomCookies: Record<string, string>
}

export const SECRET_PLATFORM_KEYS = ['bilibili', 'douyin', 'huya', 'douyu', 'xhs', 'tiktok'] as const
const PLATFORM_KEY_SET = new Set<string>(SECRET_PLATFORM_KEYS)
/** 脱敏占位符：接口回显的 Cookie 占位，保存回写时表示“沿用已有密钥” */
export const SECRET_MASK = '***'

export function getRecorderSecretsPath(userDataDir: string): string {
  return join(userDataDir, 'recorder', 'secrets.json')
}

export function roomCookieKey(providerId: unknown, channelId: unknown): string {
  return `${String(providerId ?? '')}|${String(channelId ?? '').trim()}`
}

export function emptyRecorderSecrets(): RecorderSecrets {
  return { version: 1, platformCookies: {}, roomCookies: {} }
}

function cleanMap(raw: unknown, allowKey?: (key: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') continue
    const v = value.trim()
    if (!v || v === SECRET_MASK) continue
    if (allowKey && !allowKey(key)) continue
    out[key] = v
  }
  return out
}

/** 只保留白名单 key 与非空字符串 Cookie，避免损坏/手改文件把任意内容带进引擎 */
export function normalizeRecorderSecrets(raw: unknown): RecorderSecrets {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const out: RecorderSecrets = {
    version: 1,
    platformCookies: cleanMap(src.platformCookies, (k) => PLATFORM_KEY_SET.has(k)),
    roomCookies: cleanMap(src.roomCookies, (k) => /^[A-Za-z0-9_]+\|.+$/.test(k))
  }
  if (typeof src.updatedAt === 'number' && Number.isFinite(src.updatedAt)) out.updatedAt = src.updatedAt
  return out
}

/** 读取 secrets.json：不存在返回空；损坏时备份现场并返回空（不阻塞启动） */
export function loadRecorderSecrets(secretsPath: string): RecorderSecrets {
  if (!existsSync(secretsPath)) return emptyRecorderSecrets()
  try {
    const raw = JSON.parse(readFileSync(secretsPath, 'utf-8'))
    return normalizeRecorderSecrets(raw)
  } catch {
    try {
      copyFileSync(secretsPath, `${secretsPath}.corrupt-${Date.now()}.bak`)
    } catch {
      /* 备份失败不影响启动 */
    }
    return emptyRecorderSecrets()
  }
}

function restoreChmod(file: string): void {
  try {
    chmodSync(file, 0o600)
  } catch {
    /* Windows 上权限位语义有限，失败忽略 */
  }
}

/** 原子写入 secrets.json（tmp+rename），并尽量收紧为仅当前用户可读写 */
export function saveRecorderSecrets(secretsPath: string, secrets: RecorderSecrets): boolean {
  try {
    const normalized = normalizeRecorderSecrets(secrets)
    normalized.updatedAt = Date.now()
    const dir = dirname(secretsPath)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const tmp = `${secretsPath}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(normalized, null, 2), { encoding: 'utf-8', mode: 0o600 })
    renameSync(tmp, secretsPath)
    restoreChmod(secretsPath)
    return true
  } catch {
    return false
  }
}

function secretsSignature(s: RecorderSecrets): string {
  return JSON.stringify({ p: s.platformCookies, r: s.roomCookies })
}

/** 只在内容实际变化时落盘；返回合并后的 secrets */
export function updateRecorderSecrets(
  secretsPath: string,
  mutate: (cur: RecorderSecrets) => RecorderSecrets
): RecorderSecrets {
  const before = loadRecorderSecrets(secretsPath)
  const sigBefore = secretsSignature(before)
  const next = normalizeRecorderSecrets(mutate(normalizeRecorderSecrets(before)))
  if (secretsSignature(next) !== sigBefore) saveRecorderSecrets(secretsPath, next)
  return next
}

/** 把 secrets 的平台 Cookie 合并进 recorder 配置（仅补齐空值；已有明文配置优先，兼容未搬迁场景）。就地修改。 */
export function applySecretsToRecorderConfig(recorder: Record<string, unknown> | undefined, secrets: RecorderSecrets): void {
  if (!recorder || typeof recorder !== 'object') return
  for (const key of SECRET_PLATFORM_KEYS) {
    const secret = secrets.platformCookies[key]
    if (!secret) continue
    const p = recorder[key]
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue
    const platform = p as Record<string, unknown>
    if (typeof platform.cookie === 'string' && platform.cookie.trim()) continue
    platform.cookie = secret
  }
}

/**
 * 保存配置时同步 Cookie 到 secrets.json（就地修改 recorder 保持内存里有真实值）：
 * - `***`（脱敏占位）沿用已有密钥；
 * - 非空字符串写入/更新 secrets；
 * - 空字符串删除对应密钥。
 */
export function syncRecorderCookiesToSecrets(
  recorder: Record<string, unknown> | undefined,
  secretsPath: string
): void {
  if (!recorder || typeof recorder !== 'object') return
  const applyTo = (cur: RecorderSecrets): RecorderSecrets => {
    const next: RecorderSecrets = {
      version: 1,
      platformCookies: { ...cur.platformCookies },
      roomCookies: { ...cur.roomCookies }
    }
    for (const key of SECRET_PLATFORM_KEYS) {
      const p = recorder[key]
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue
      const platform = p as Record<string, unknown>
      if (!Object.prototype.hasOwnProperty.call(platform, 'cookie')) continue
      const value = platform.cookie
      if (value === undefined || value === SECRET_MASK) {
        // 占位符：内存里补回真实值（供后续逻辑/热加载使用），secrets 保持不变
        platform.cookie = next.platformCookies[key] || ''
        continue
      }
      if (typeof value !== 'string') continue
      const trimmed = value.trim()
      if (!trimmed) {
        delete next.platformCookies[key]
        platform.cookie = ''
      } else {
        next.platformCookies[key] = trimmed
        platform.cookie = trimmed
      }
    }
    return next
  }
  updateRecorderSecrets(secretsPath, applyTo)
}

/** 落盘用的配置副本：平台 Cookie 一律写空（明文只留 secrets.json） */
export function stripRecorderCookiesForDisk<T extends { recorder?: unknown }>(config: T): T {
  const recorder = config.recorder
  if (!recorder || typeof recorder !== 'object' || Array.isArray(recorder)) return config
  const clone: Record<string, unknown> = { ...(recorder as Record<string, unknown>) }
  for (const key of SECRET_PLATFORM_KEYS) {
    const p = clone[key]
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue
    const platform = p as Record<string, unknown>
    if (Object.prototype.hasOwnProperty.call(platform, 'cookie') || typeof platform.cookie === 'string') {
      clone[key] = { ...platform, cookie: '' }
    }
  }
  return { ...config, recorder: clone }
}

function writeJsonAtomicFile(file: string, data: unknown): boolean {
  try {
    const dir = dirname(file)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8')
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

export interface LegacySecretsMigrationResult {
  changedConfig: boolean
  changedRooms: boolean
  platformCookies: number
  roomCookies: number
}

/**
 * 启动时一次性把旧版本遗留在 config.json（recorder.<platform>.cookie）与 rooms.json（rooms[].cookie）里的
 * 明文 Cookie 搬进 secrets.json 并从原文件清除；幂等，文件不存在/没有 Cookie 时不做任何写入。
 */
export function migrateLegacySecretsOnStartup(userDataDir: string): LegacySecretsMigrationResult {
  const result: LegacySecretsMigrationResult = {
    changedConfig: false,
    changedRooms: false,
    platformCookies: 0,
    roomCookies: 0
  }
  const secretsPath = getRecorderSecretsPath(userDataDir)
  const configPath = join(userDataDir, 'config.json')
  const roomsPath = join(userDataDir, 'recorder', 'rooms.json')

  const collectedPlatform: Record<string, string> = {}
  let configObj: Record<string, unknown> | null = null
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf-8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        configObj = parsed as Record<string, unknown>
        const rec = configObj.recorder
        if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
          for (const key of SECRET_PLATFORM_KEYS) {
            const p = (rec as Record<string, unknown>)[key]
            if (!p || typeof p !== 'object' || Array.isArray(p)) continue
            const platform = p as Record<string, unknown>
            if (typeof platform.cookie !== 'string') continue
            const trimmed = platform.cookie.trim()
            if (!trimmed || trimmed === SECRET_MASK) continue
            collectedPlatform[key] = trimmed
            platform.cookie = ''
            result.changedConfig = true
            result.platformCookies += 1
          }
        }
      }
    } catch {
      configObj = null
    }
  }

  const collectedRooms: Record<string, string> = {}
  let roomsFile: Record<string, unknown> | null = null
  let roomsArray: unknown[] | null = null
  if (existsSync(roomsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(roomsPath, 'utf-8'))
      if (Array.isArray(parsed)) {
        roomsArray = parsed
      } else if (parsed && typeof parsed === 'object') {
        roomsFile = parsed as Record<string, unknown>
        if (Array.isArray(roomsFile.rooms)) roomsArray = roomsFile.rooms as unknown[]
      }
      if (roomsArray) {
        for (const item of roomsArray) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue
          const room = item as Record<string, unknown>
          if (typeof room.cookie !== 'string') continue
          const trimmed = room.cookie.trim()
          if (trimmed) {
            const key = roomCookieKey(room.providerId, room.channelId)
            collectedRooms[key] = trimmed
            result.roomCookies += 1
          }
          delete room.cookie
          result.changedRooms = true
        }
      }
    } catch {
      roomsArray = null
    }
  }

  if (result.platformCookies > 0 || result.roomCookies > 0) {
    updateRecorderSecrets(secretsPath, (cur) => ({
      version: 1,
      platformCookies: { ...cur.platformCookies, ...collectedPlatform },
      roomCookies: { ...cur.roomCookies, ...collectedRooms }
    }))
  }
  if (result.changedConfig && configObj) writeJsonAtomicFile(configPath, configObj)
  if (result.changedRooms && roomsArray) {
    const payload = roomsFile ? { ...roomsFile, rooms: roomsArray } : { version: 1, updatedAt: Date.now(), rooms: roomsArray }
    writeJsonAtomicFile(roomsPath, payload)
  }
  return result
}

/** 房间配置里如果还带明文 Cookie（旧 rooms.json / 测试夹具），抽取到内存 map 并返回剥离后的房间 */
export function extractRoomCookie(
  room: Record<string, unknown>,
  target: Map<string, string>
): Record<string, unknown> {
  if (!room || typeof room !== 'object') return room
  if (typeof room.cookie === 'string' && room.cookie.trim()) {
    target.set(roomCookieKey(room.providerId, room.channelId), room.cookie.trim())
  }
  if (!Object.prototype.hasOwnProperty.call(room, 'cookie')) return room
  const { cookie: _drop, ...rest } = room
  return rest
}

/** 调试/日志用：判断文件是否存在（测试辅助，不读内容） */
export function secretsFileExists(secretsPath: string): boolean {
  try {
    return statSync(secretsPath).isFile()
  } catch {
    return false
  }
}
