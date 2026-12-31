import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createRecorderBackup,
  formatBackupDirName,
  listRecorderBackups,
  parseBackupDirName,
  readRecorderBackupManifest,
  runRecorderBackupOnce,
  type RecorderBackupManifest,
} from '../src/main/recorderBackup'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

let dir = ''

function writeSource(userDataDir: string, rel: string, content: string): void {
  const full = join(userDataDir, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content, 'utf-8')
}

function seedSources(userDataDir: string): void {
  writeSource(userDataDir, 'config.json', '{"recorder":{"bilibili":{"cookie":""}}}')
  writeSource(userDataDir, 'recorder/rooms.json', '{"rooms":[{"roomId":"1"}]}')
  writeSource(userDataDir, 'recorder/secrets.json', '{"version":1,"platformCookies":{},"roomCookies":{}}')
  writeSource(userDataDir, 'recorder/history.jsonl', '{"id":1}\n{"id":2}\n')
}

function backupNames(userDataDir: string): string[] {
  const backupsDir = join(userDataDir, 'recorder', 'backups')
  if (!existsSync(backupsDir)) return []
  try {
    return readdirSync(backupsDir).sort()
  } catch {
    // backups 路径被文件占用时不是目录
    return []
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vm-recorder-backup-'))
})

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('recorderBackup 目录名工具', () => {
  it('formatBackupDirName 用本地时间生成 YYYYMMDD-HHmmss，parseBackupDirName 可逆', () => {
    const ts = new Date(2026, 0, 15, 10, 20, 30, 456).getTime()
    const wholeSecond = new Date(2026, 0, 15, 10, 20, 30).getTime()
    expect(formatBackupDirName(ts)).toBe('20260115-102030')
    // 目录名只精确到秒，解析回来是该秒的本地时间
    expect(parseBackupDirName('20260115-102030')).toEqual({ ts: wholeSecond, seq: 1 })
    expect(parseBackupDirName('20260115-102030-3')).toEqual({ ts: wholeSecond, seq: 3 })
    for (const bad of ['not-a-backup', '.tmp-123', '20261301-000000', '20260231-000000', '20260115-250000', '2026011-102030']) {
      expect(parseBackupDirName(bad)).toBeNull()
    }
  })
})

describe('runBackupOnce 首次备份', () => {
  it('生成 <YYYYMMDD-HHmmss> 目录与 manifest.json，文件内容与源一致且无 .tmp 残留', () => {
    seedSources(dir)
    const ts = new Date(2026, 0, 15, 10, 20, 30).getTime()
    const result = runRecorderBackupOnce({ userDataDir: dir, now: () => ts })

    expect(result.ok).toBe(true)
    expect(result.skipped).toBeUndefined()
    expect(result.name).toBe('20260115-102030')
    expect(result.dir).toBe(join(dir, 'recorder', 'backups', '20260115-102030'))
    expect(result.removed).toEqual([])

    // backups/ 下只有正式目录，没有 .tmp-* 半成品
    expect(backupNames(dir)).toEqual(['20260115-102030'])

    const backupDir = result.dir as string
    for (const name of ['config.json', 'rooms.json', 'secrets.json', 'history.jsonl']) {
      expect(existsSync(join(backupDir, name))).toBe(true)
    }
    expect(readFileSync(join(backupDir, 'config.json'), 'utf-8')).toBe(
      readFileSync(join(dir, 'config.json'), 'utf-8')
    )
    expect(readFileSync(join(backupDir, 'history.jsonl'), 'utf-8')).toBe('{"id":1}\n{"id":2}\n')

    const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf-8')) as RecorderBackupManifest
    expect(manifest.version).toBe(1)
    expect(manifest.createdAt).toBe(ts)
    expect(manifest.files.map((f) => f.name)).toEqual(['config.json', 'rooms.json', 'secrets.json', 'history.jsonl'])
    for (const f of manifest.files) {
      expect(f.size).toBe(readFileSync(join(backupDir, f.name)).length)
    }
    // 源文件保持在原位、未被移动
    expect(existsSync(join(dir, 'config.json'))).toBe(true)
    expect(existsSync(join(dir, 'recorder', 'secrets.json'))).toBe(true)
  })

  it('缺少 config.json 时跳过它；所有源文件都不存在时跳过且不创建目录', () => {
    writeSource(dir, 'recorder/rooms.json', '{"rooms":[]}')
    const ts = new Date(2026, 0, 15, 10, 20, 30).getTime()
    const result = runRecorderBackupOnce({ userDataDir: dir, now: () => ts })
    expect(result.ok).toBe(true)
    expect(result.files?.map((f) => f.name)).toEqual(['rooms.json'])
    expect(existsSync(join(result.dir as string, 'config.json'))).toBe(false)
    expect(existsSync(join(result.dir as string, 'secrets.json'))).toBe(false)

    const emptyDir = mkdtempSync(join(tmpdir(), 'vm-recorder-backup-empty-'))
    try {
      const skipped = runRecorderBackupOnce({ userDataDir: emptyDir, now: () => ts })
      expect(skipped).toEqual({ ok: true, skipped: true, reason: 'no-source-files' })
      expect(existsSync(join(emptyDir, 'recorder', 'backups'))).toBe(false)
    } finally {
      rmSync(emptyDir, { recursive: true, force: true })
    }
  })

  it('同一秒内重复执行（minIntervalMs: 0）生成带 -2 后缀的新目录，互不覆盖', () => {
    seedSources(dir)
    const ts = new Date(2026, 0, 15, 10, 20, 30).getTime()
    const bak = createRecorderBackup({ userDataDir: dir, now: () => ts, minIntervalMs: 0 })
    const first = bak.runBackupOnce()
    const second = bak.runBackupOnce()
    expect(first.ok && second.ok).toBe(true)
    expect(first.name).toBe('20260115-102030')
    expect(second.name).toBe('20260115-102030-2')
    expect(backupNames(dir)).toEqual(['20260115-102030', '20260115-102030-2'])
    // 两个目录各自都有完整 manifest
    expect(readRecorderBackupManifest(second.dir as string)?.version).toBe(1)
    expect(readRecorderBackupManifest(first.dir as string)?.version).toBe(1)
  })
})

describe('runBackupOnce 节流（minIntervalMs，默认 24h）', () => {
  it('首次执行；24h 内再次调用直接跳过；超过间隔后生成新目录', () => {
    seedSources(dir)
    const t0 = new Date(2026, 0, 15, 10, 0, 0).getTime()
    let clock = t0
    const bak = createRecorderBackup({ userDataDir: dir, now: () => clock })

    const first = bak.runBackupOnce()
    expect(first.ok).toBe(true)
    expect(first.skipped).toBeUndefined()

    // 12 小时后：仍在 24h 节流窗口内
    clock = t0 + 12 * HOUR_MS
    expect(bak.runBackupOnce()).toEqual({ ok: true, skipped: true, reason: 'throttled' })
    // 23h59m 仍跳过
    clock = t0 + DAY_MS - 60 * 1000
    expect(bak.runBackupOnce()).toEqual({ ok: true, skipped: true, reason: 'throttled' })
    expect(backupNames(dir)).toEqual(['20260115-100000'])

    // 超过 24h：允许再次备份
    clock = t0 + DAY_MS + 60 * 1000
    const second = bak.runBackupOnce()
    expect(second.ok).toBe(true)
    expect(second.skipped).toBeUndefined()
    expect(second.name).toBe(formatBackupDirName(clock))
    expect(backupNames(dir)).toEqual(['20260115-100000', formatBackupDirName(clock)])
  })

  it('minIntervalMs: 0 时不受节流限制，每次执行都生成新目录', () => {
    seedSources(dir)
    let clock = new Date(2026, 0, 15, 10, 0, 0).getTime()
    const bak = createRecorderBackup({ userDataDir: dir, now: () => clock, minIntervalMs: 0 })
    for (let i = 0; i < 3; i++) {
      const r = bak.runBackupOnce()
      expect(r.ok).toBe(true)
      expect(r.skipped).toBeUndefined()
      expect(r.name).toBe(formatBackupDirName(clock))
      clock += 1000
    }
    expect(backupNames(dir)).toHaveLength(3)
  })

  it('自定义 minIntervalMs 生效（如 1 小时）', () => {
    seedSources(dir)
    const t0 = new Date(2026, 0, 15, 10, 0, 0).getTime()
    let clock = t0
    const bak = createRecorderBackup({ userDataDir: dir, now: () => clock, minIntervalMs: HOUR_MS })
    expect(bak.runBackupOnce().ok).toBe(true)
    clock = t0 + 30 * 60 * 1000
    expect(bak.runBackupOnce().reason).toBe('throttled')
    clock = t0 + 61 * 60 * 1000
    expect(bak.runBackupOnce().skipped).toBeUndefined()
  })
})

describe('runBackupOnce 保留策略', () => {
  it('按 keepDays 删除超期旧目录，保留期内的备份不动', () => {
    seedSources(dir)
    const t0 = new Date(2026, 0, 10, 8, 0, 0).getTime()
    let clock = t0
    const timePoints = [t0, t0 + 25 * HOUR_MS, t0 + 50 * HOUR_MS, t0 + 75 * HOUR_MS]
    const bak = createRecorderBackup({ userDataDir: dir, now: () => clock, keepDays: 2, maxBackups: 10 })

    const names: string[] = []
    for (const t of timePoints) {
      clock = t
      const r = bak.runBackupOnce()
      expect(r.ok).toBe(true)
      names.push(r.name as string)
    }
    // 最后一次（t0+75h）cutoff = t0+75h-48h = t0+27h：t0 与 t0+25h 超期被删，t0+50h 与 t0+75h 保留
    expect(backupNames(dir)).toEqual([names[2], names[3]].sort())
    // 旧目录确实被删掉
    expect(existsSync(join(dir, 'recorder', 'backups', names[0]))).toBe(false)
    expect(existsSync(join(dir, 'recorder', 'backups', names[1]))).toBe(false)
    // 源文件与备份目录之外的标记文件不受影响
    expect(existsSync(join(dir, 'config.json'))).toBe(true)
    expect(existsSync(join(dir, 'recorder', 'secrets.json'))).toBe(true)
  })

  it('超过 maxBackups 份时按目录名排序删最旧的，且只清理自己生成的目录', () => {
    seedSources(dir)
    const t0 = new Date(2026, 0, 10, 8, 0, 0).getTime()
    let clock = t0
    const bak = createRecorderBackup({ userDataDir: dir, now: () => clock, keepDays: 365, maxBackups: 2 })
    const backupsDir = join(dir, 'recorder', 'backups')
    mkdirSync(backupsDir, { recursive: true })
    // 非本模块生成的目录 / 文件不得被清理，也不参与份数统计
    mkdirSync(join(backupsDir, 'not-a-backup'), { recursive: true })
    writeFileSync(join(backupsDir, 'notes.txt'), 'keep me', 'utf-8')
    mkdirSync(join(backupsDir, '.tmp-stale'), { recursive: true })

    const names: string[] = []
    for (let i = 0; i < 4; i++) {
      clock = t0 + i * 25 * HOUR_MS
      const r = bak.runBackupOnce()
      expect(r.ok).toBe(true)
      names.push(r.name as string)
    }
    const expectedKept = [names[2], names[3]].sort()
    expect(backupNames(dir).filter((n) => n.startsWith('2026'))).toEqual(expectedKept)
    expect(existsSync(join(backupsDir, 'not-a-backup'))).toBe(true)
    expect(existsSync(join(backupsDir, 'notes.txt'))).toBe(true)
    expect(existsSync(join(backupsDir, '.tmp-stale'))).toBe(true)
    // 列表只返回自有备份目录，按从旧到新排序
    expect(listRecorderBackups(dir).map((b) => b.name)).toEqual(expectedKept)
  })
})

describe('健壮性：异常不抛出', () => {
  it('备份根路径被文件占用时返回 { ok:false, error } 而不抛出', () => {
    seedSources(dir)
    mkdirSync(join(dir, 'recorder'), { recursive: true })
    writeFileSync(join(dir, 'recorder', 'backups'), 'i am a file, not a directory', 'utf-8')
    const ts = new Date(2026, 0, 15, 10, 20, 30).getTime()

    let result: ReturnType<typeof runRecorderBackupOnce> | null = null
    expect(() => {
      result = runRecorderBackupOnce({ userDataDir: dir, now: () => ts })
    }).not.toThrow()
    expect(result?.ok).toBe(false)
    expect(typeof result?.error).toBe('string')
    expect((result?.error as string).length).toBeGreaterThan(0)

    // 损坏场景下也不留下 .tmp-* 残留
    expect(backupNames(dir).filter((n) => n.startsWith('.tmp-'))).toEqual([])
  })

  it('backups/ 内的损坏目录（非法名称 / 空目录）不影响备份与读取', () => {
    seedSources(dir)
    const backupsDir = join(dir, 'recorder', 'backups')
    mkdirSync(join(backupsDir, 'garbage-name'), { recursive: true })
    mkdirSync(join(backupsDir, '20260101-000000'), { recursive: true })
    writeFileSync(join(backupsDir, '20260101-000000', 'manifest.json'), '{ broken json', 'utf-8')

    const ts = new Date(2026, 0, 15, 10, 20, 30).getTime()
    const result = runRecorderBackupOnce({ userDataDir: dir, now: () => ts, keepDays: 100, maxBackups: 10 })
    expect(result.ok).toBe(true)
    expect(result.name).toBe('20260115-102030')

    // 损坏目录的 manifest 读取返回 null，不抛异常
    expect(readRecorderBackupManifest(join(backupsDir, '20260101-000000'))).toBeNull()
    expect(readRecorderBackupManifest(join(backupsDir, 'not-exist'))).toBeNull()
    expect(readRecorderBackupManifest(result.dir as string)?.version).toBe(1)

    // 坏目录名被 listRecorderBackups 忽略
    expect(listRecorderBackups(dir).map((b) => b.name)).toEqual(['20260101-000000', '20260115-102030'])
  })

  it('清单读取：version 不是 1 或字段缺失时返回 null', () => {
    const backupDir = join(dir, 'b')
    mkdirSync(backupDir, { recursive: true })
    writeFileSync(join(backupDir, 'manifest.json'), JSON.stringify({ version: 2, createdAt: 1, files: [] }), 'utf-8')
    expect(readRecorderBackupManifest(backupDir)).toBeNull()
    writeFileSync(join(backupDir, 'manifest.json'), JSON.stringify({ version: 1, createdAt: 'x', files: [] }), 'utf-8')
    expect(readRecorderBackupManifest(backupDir)).toBeNull()
    writeFileSync(
      join(backupDir, 'manifest.json'),
      JSON.stringify({ version: 1, createdAt: 123, files: [{ name: 'config.json', size: 3 }] }),
      'utf-8'
    )
    expect(readRecorderBackupManifest(backupDir)).toEqual({
      version: 1,
      createdAt: 123,
      files: [{ name: 'config.json', size: 3 }],
    })
  })
})
