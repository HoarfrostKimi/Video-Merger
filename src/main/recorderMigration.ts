// recorderMigration.ts - 首次启动时把旧 biliLive-tools appConfig.json 的录播设置与房间列表导入本 App
// 只在 App 配置里还没有 recorder 块且未导入过时执行一次；原文件不删，先备份到 userData/recorder/。
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'
import { join } from 'path'
import { sanitizeRecorderConfig, type RecorderConfig } from '../shared/recorderConfig'
import {
  SECRET_PLATFORM_KEYS,
  getRecorderSecretsPath,
  roomCookieKey,
  updateRecorderSecrets
} from './recorderSecrets'

const SUPPORTED_PROVIDERS = new Set(['Bilibili', 'DouYin', 'HuYa', 'DouYu', 'XHS', 'TikTok'])

const ROOM_KEYS = [
  'id', 'providerId', 'channelId', 'remarks', 'disableAutoCheck', 'quality',
  'streamPriorities', 'sourcePriorities', 'extra', 'noGlobalFollowFields',
  'qualityRetry', 'formatName', 'useM3U8Proxy', 'codecName', 'source',
  'videoFormat', 'recorderType', 'cookie', 'doubleScreen', 'cookieMode', 'uid',
  'api', 'proxy', 'onlyAudio', 'segment', 'customHost', 'segmentOnTitleChange', 'weight'
] as const

export interface LegacyRecorderRoom {
  id: string
  providerId: string
  channelId: string
  remarks?: string
  disableAutoCheck?: boolean
  [key: string]: unknown
}

export interface LegacyRecorderImport {
  recorder: RecorderConfig
  rooms: LegacyRecorderRoom[]
  skippedRooms: number
}

export interface RecorderMigrationOptions {
  legacyConfigPath?: string
  userDataDir: string
  hasRecorderConfig: boolean
  saveRecorder: (recorder: RecorderConfig) => boolean
}

export interface RecorderMigrationResult {
  migrated: boolean
  reason?: string
  roomCount?: number
  backupPath?: string
  roomsPath?: string
  markerPath?: string
}

export function getDefaultLegacyBltConfigPath(appDataDir?: string): string {
  const base = appDataDir || process.env.APPDATA || ''
  return join(base, 'biliLive-tools', 'appConfig.json')
}

export function extractLegacyRooms(raw: unknown): { rooms: LegacyRecorderRoom[]; skippedRooms: number } {
  const list = Array.isArray(raw) ? raw : []
  const rooms: LegacyRecorderRoom[] = []
  let skippedRooms = 0
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      skippedRooms++
      continue
    }
    const src = item as Record<string, unknown>
    const providerId = typeof src.providerId === 'string' ? src.providerId : ''
    const channelId = src.channelId === undefined || src.channelId === null ? '' : String(src.channelId).trim()
    if (!SUPPORTED_PROVIDERS.has(providerId) || !channelId) {
      skippedRooms++
      continue
    }
    const dupeKey = `${providerId}|${channelId}`
    if (seen.has(dupeKey)) {
      skippedRooms++
      continue
    }
    seen.add(dupeKey)
    const room: Record<string, unknown> = {}
    for (const key of ROOM_KEYS) {
      if (src[key] !== undefined) room[key] = src[key]
    }
    room.id = typeof src.id === 'string' && src.id ? src.id : randomUUID()
    room.providerId = providerId
    room.channelId = channelId
    room.remarks = typeof src.remarks === 'string' ? src.remarks : ''
    room.disableAutoCheck = src.disableAutoCheck === true
    if (!room.extra || typeof room.extra !== 'object' || Array.isArray(room.extra)) {
      room.extra = { createTimestamp: Date.now() }
    }
    rooms.push(room as LegacyRecorderRoom)
  }
  return { rooms, skippedRooms }
}

/** 纯函数：根据旧 appConfig.json 生成导入数据；没有可导入内容时返回 null。 */
export function buildLegacyRecorderImport(legacyConfig: unknown): LegacyRecorderImport | null {
  if (!legacyConfig || typeof legacyConfig !== 'object' || Array.isArray(legacyConfig)) return null
  const cfg = legacyConfig as Record<string, unknown>
  if (!cfg.recorder || typeof cfg.recorder !== 'object' || Array.isArray(cfg.recorder)) return null
  const recorder = sanitizeRecorderConfig(cfg.recorder)
  const { rooms, skippedRooms } = extractLegacyRooms(cfg.recorders)
  return { recorder, rooms, skippedRooms }
}

/** 启动时调用：执行一次性迁移（带标记文件，失败可重试，不覆盖已有 rooms.json / App 配置）。 */
export function migrateLegacyRecorderOnStartup(opts: RecorderMigrationOptions): RecorderMigrationResult {
  const dataDir = join(opts.userDataDir, 'recorder')
  const markerPath = join(dataDir, 'legacy-import.json')
  const roomsPath = join(dataDir, 'rooms.json')
  if (opts.hasRecorderConfig) return { migrated: false, reason: 'app-config-has-recorder' }
  if (existsSync(markerPath)) return { migrated: false, reason: 'already-imported' }

  const legacyPath = opts.legacyConfigPath || getDefaultLegacyBltConfigPath()
  if (!existsSync(legacyPath)) return { migrated: false, reason: 'no-legacy-config' }

  let legacyRaw: unknown
  try {
    legacyRaw = JSON.parse(readFileSync(legacyPath, 'utf-8'))
  } catch {
    return { migrated: false, reason: 'legacy-config-unreadable' }
  }
  const parsed = buildLegacyRecorderImport(legacyRaw)
  if (!parsed) return { migrated: false, reason: 'legacy-config-has-no-recorder' }

  try {
    mkdirSync(dataDir, { recursive: true })
    const backupPath = join(dataDir, `legacy-blt-appConfig-${Date.now()}.json`)
    copyFileSync(legacyPath, backupPath)

    // Cookie 拆分：平台级与房间级明文 Cookie 写入 userData/recorder/secrets.json，config/rooms 只留空值
    const platformCookies: Record<string, string> = {}
    const cleanRecorder = JSON.parse(JSON.stringify(parsed.recorder)) as RecorderConfig
    for (const key of SECRET_PLATFORM_KEYS) {
      const platform = (cleanRecorder as unknown as Record<string, Record<string, unknown>>)[key]
      if (!platform || typeof platform !== 'object') continue
      const cookie = platform.cookie
      if (typeof cookie === 'string' && cookie.trim()) platformCookies[key] = cookie.trim()
      if (Object.prototype.hasOwnProperty.call(platform, 'cookie')) platform.cookie = ''
    }
    const roomCookies: Record<string, string> = {}
    const cleanRooms = parsed.rooms.map((room) => {
      const { cookie, ...rest } = room as Record<string, unknown>
      if (typeof cookie === 'string' && cookie.trim()) {
        roomCookies[roomCookieKey(room.providerId, room.channelId)] = cookie.trim()
      }
      return rest as unknown as LegacyRecorderRoom
    })
    if (Object.keys(platformCookies).length || Object.keys(roomCookies).length) {
      updateRecorderSecrets(getRecorderSecretsPath(opts.userDataDir), (cur) => ({
        version: 1,
        platformCookies: { ...cur.platformCookies, ...platformCookies },
        roomCookies: { ...cur.roomCookies, ...roomCookies }
      }))
    }

    if (!existsSync(roomsPath)) {
      const payload = { version: 1, updatedAt: Date.now(), rooms: cleanRooms }
      const tmp = `${roomsPath}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8')
      renameSync(tmp, roomsPath)
    }
    const ok = opts.saveRecorder(cleanRecorder)
    if (!ok) return { migrated: false, reason: 'save-recorder-config-failed' }
    writeFileSync(markerPath, JSON.stringify({
      migratedAt: Date.now(),
      source: legacyPath,
      backup: backupPath,
      roomCount: parsed.rooms.length,
      skippedRooms: parsed.skippedRooms
    }, null, 2), 'utf-8')
    return { migrated: true, roomCount: parsed.rooms.length, backupPath, roomsPath, markerPath }
  } catch (e) {
    return { migrated: false, reason: `migration-error: ${(e as Error)?.message || e}` }
  }
}

