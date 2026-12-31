// recorderSecrets.test.ts - 录播 Cookie 密钥文件：规范化/读写/损坏备份/保存同步/启动搬迁与旧配置迁移
import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RECORDER_DEFAULTS, sanitizeRecorderConfig } from '../src/shared/recorderConfig'
import {
  applySecretsToRecorderConfig,
  getRecorderSecretsPath,
  loadRecorderSecrets,
  migrateLegacySecretsOnStartup,
  normalizeRecorderSecrets,
  roomCookieKey,
  saveRecorderSecrets,
  stripRecorderCookiesForDisk,
  syncRecorderCookiesToSecrets
} from '../src/main/recorderSecrets'
import { migrateLegacyRecorderOnStartup } from '../src/main/recorderMigration'

function withTmp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'vm-secrets-'))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

describe('recorderSecrets 纯函数与文件读写', () => {
  it('只保留白名单平台 key、非空字符串与非占位符 Cookie', () => {
    const s = normalizeRecorderSecrets({
      platformCookies: { douyin: ' ttwid=1 ', evil: 'x', bilibili: '***', xhs: '', huya: 123 },
      roomCookies: { 'DouYin|123': 'room=1', bad: 'y', 'Bilibili|456': '  ' }
    })
    expect(s.platformCookies).toEqual({ douyin: 'ttwid=1' })
    expect(s.roomCookies).toEqual({ 'DouYin|123': 'room=1' })
  })

  it('读写往返、损坏文件备份并回退空结构', () => {
    withTmp((dir) => {
      const p = getRecorderSecretsPath(dir)
      expect(loadRecorderSecrets(p)).toEqual({ version: 1, platformCookies: {}, roomCookies: {} })
      expect(saveRecorderSecrets(p, { version: 1, platformCookies: { douyin: 'a=b' }, roomCookies: { 'DouYin|1': 'c=d' } })).toBe(true)
      const loaded = loadRecorderSecrets(p)
      expect(loaded.platformCookies.douyin).toBe('a=b')
      expect(loaded.roomCookies['DouYin|1']).toBe('c=d')

      writeFileSync(p, '{broken json', 'utf-8')
      expect(loadRecorderSecrets(p)).toEqual({ version: 1, platformCookies: {}, roomCookies: {} })
      expect(readdirSync(join(dir, 'recorder')).some((n) => n.startsWith('secrets.json.corrupt-'))).toBe(true)
    })
  })

  it('syncRecorderCookiesToSecrets：写入/占位符沿用/空值删除，落盘副本剥离明文', () => {
    withTmp((dir) => {
      const p = getRecorderSecretsPath(dir)
      const recorder = sanitizeRecorderConfig({
        ...RECORDER_DEFAULTS,
        douyin: { ...RECORDER_DEFAULTS.douyin, cookie: 'ttwid=abc' },
        bilibili: { ...RECORDER_DEFAULTS.bilibili, cookie: '' }
      })
      syncRecorderCookiesToSecrets(recorder as unknown as Record<string, unknown>, p)
      expect(loadRecorderSecrets(p).platformCookies).toEqual({ douyin: 'ttwid=abc' })
      const disk = stripRecorderCookiesForDisk({ recorder })
      expect((disk.recorder as typeof RECORDER_DEFAULTS).douyin.cookie).toBe('')
      expect((disk.recorder as typeof RECORDER_DEFAULTS).bilibili.cookie).toBe('')
      expect(recorder.douyin.cookie).toBe('ttwid=abc')

      // 脱敏占位符 ***：沿用已有密钥
      const masked = sanitizeRecorderConfig({
        ...RECORDER_DEFAULTS,
        douyin: { ...RECORDER_DEFAULTS.douyin, cookie: '***' }
      })
      syncRecorderCookiesToSecrets(masked as unknown as Record<string, unknown>, p)
      expect(masked.douyin.cookie).toBe('ttwid=abc')
      expect(loadRecorderSecrets(p).platformCookies.douyin).toBe('ttwid=abc')

      // 空值：删除密钥
      const cleared = sanitizeRecorderConfig({ ...RECORDER_DEFAULTS, douyin: { ...RECORDER_DEFAULTS.douyin, cookie: '' } })
      syncRecorderCookiesToSecrets(cleared as unknown as Record<string, unknown>, p)
      expect(loadRecorderSecrets(p).platformCookies.douyin).toBeUndefined()
    })
  })

  it('applySecretsToRecorderConfig 只补空值，已有明文优先', () => {
    const r = sanitizeRecorderConfig({
      ...RECORDER_DEFAULTS,
      bilibili: { ...RECORDER_DEFAULTS.bilibili, cookie: 'keep=1' }
    })
    applySecretsToRecorderConfig(r as unknown as Record<string, unknown>, {
      version: 1,
      platformCookies: { bilibili: 'secret=1', douyin: 'ttwid=2' },
      roomCookies: {}
    })
    expect(r.bilibili.cookie).toBe('keep=1')
    expect(r.douyin.cookie).toBe('ttwid=2')
  })
})

describe('启动搬迁旧明文 Cookie', () => {
  it('把 config.json 与 rooms.json 的明文 Cookie 移入 secrets.json 并清除原文件，幂等', () => {
    withTmp((dir) => {
      mkdirSync(join(dir, 'recorder'), { recursive: true })
      writeFileSync(join(dir, 'config.json'), JSON.stringify({
        inputFolder: 'D://in',
        recorder: { autoRecord: false, douyin: { cookie: 'ttwid=cfg' }, bilibili: { cookie: '' } }
      }, null, 2))
      writeFileSync(join(dir, 'recorder', 'rooms.json'), JSON.stringify({
        version: 1,
        rooms: [
          { id: 'r1', providerId: 'DouYin', channelId: '123', remarks: '甲', cookie: 'room=1' },
          { id: 'r2', providerId: 'Bilibili', channelId: '456', remarks: '乙', cookie: '' }
        ]
      }, null, 2))

      const res = migrateLegacySecretsOnStartup(dir)
      expect(res.changedConfig).toBe(true)
      expect(res.changedRooms).toBe(true)
      expect(res.platformCookies).toBe(1)
      expect(res.roomCookies).toBe(1)

      const cfgDisk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8'))
      expect(cfgDisk.recorder.douyin.cookie).toBe('')
      expect(cfgDisk.inputFolder).toBe('D://in')
      const roomsDisk = JSON.parse(readFileSync(join(dir, 'recorder', 'rooms.json'), 'utf-8'))
      expect(roomsDisk.rooms[0]).not.toHaveProperty('cookie')
      expect(roomsDisk.rooms[0].remarks).toBe('甲')
      const secrets = loadRecorderSecrets(getRecorderSecretsPath(dir))
      expect(secrets.platformCookies.douyin).toBe('ttwid=cfg')
      expect(secrets.roomCookies[roomCookieKey('DouYin', '123')]).toBe('room=1')
      expect(existsSync(getRecorderSecretsPath(dir))).toBe(true)

      // 幂等：第二次不再写入
      const res2 = migrateLegacySecretsOnStartup(dir)
      expect(res2).toEqual({ changedConfig: false, changedRooms: false, platformCookies: 0, roomCookies: 0 })
    })
  })

  it('旧 biliLive-tools 迁移：平台/房间 Cookie 进 secrets.json，保存的 recorder 与 rooms.json 不含明文', () => {
    withTmp((dir) => {
      const legacyPath = join(dir, 'legacy.json')
      writeFileSync(legacyPath, JSON.stringify({
        recorder: { savePath: 'D://', autoRecord: false, douyin: { cookie: 'ttwid=legacy' } },
        recorders: [{ id: 'r1', providerId: 'DouYin', channelId: '9', remarks: '甲', cookie: 'room=legacy' }]
      }))
      let saved: ReturnType<typeof sanitizeRecorderConfig> | null = null
      const res = migrateLegacyRecorderOnStartup({
        legacyConfigPath: legacyPath,
        userDataDir: dir,
        hasRecorderConfig: false,
        saveRecorder: (r) => { saved = r; return true }
      })
      expect(res.migrated).toBe(true)
      expect(saved!.douyin.cookie).toBe('')
      const rooms = JSON.parse(readFileSync(join(dir, 'recorder', 'rooms.json'), 'utf-8'))
      expect(rooms.rooms[0]).not.toHaveProperty('cookie')
      const secrets = loadRecorderSecrets(getRecorderSecretsPath(dir))
      expect(secrets.platformCookies.douyin).toBe('ttwid=legacy')
      expect(secrets.roomCookies['DouYin|9']).toBe('room=legacy')
    })
  })
})
