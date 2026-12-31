// recorderBackup.ts - 录播配置与状态自动备份（纯 Node，不依赖 Electron）
//
// 备份内容（存在才备份）：
//   <userData>/config.json
//   <userData>/recorder/rooms.json
//   <userData>/recorder/secrets.json
//   <userData>/recorder/history.jsonl
// 落到 <userData>/recorder/backups/<YYYYMMDD-HHmmss>/（本地时间），并写 manifest.json：
//   { version: 1, createdAt, files: [{ name, size }] }
//
// 约定：
// - config.json 由主进程落盘时已剥离 Cookie（明文 Cookie 只在 secrets.json），这里不做额外脱敏；
// - 先写入 backups/.tmp-* 临时目录，全部完成后再 rename 为正式目录，绝不产生半成品备份目录；
// - 节流：距最近一次成功备份不足 minIntervalMs（默认 24h）直接跳过；
// - 保留：超过 keepDays（默认 7 天）或超出最近 maxBackups（默认 10 份）的旧备份按目录名从旧到新删除，
//   且只删除 backups/ 下符合 YYYYMMDD-HHmmss（可带 -N 冲突后缀）的自有目录，绝不触碰其他文件；
// - 任何异常都被捕获并返回 { ok: false, error }，不向调用方抛出。
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

export interface RecorderBackupOptions {
  userDataDir: string
  /** 时间源（毫秒），默认 Date.now；测试可注入以模拟跨天 */
  now?: () => number
  /** 保留天数，默认 7 */
  keepDays?: number
  /** 最多保留份数，默认 10（超出按目录名排序删最旧的） */
  maxBackups?: number
  /** 两次备份的最小间隔（毫秒），默认 24h；传 0 可强制每次执行 */
  minIntervalMs?: number
}

export interface RecorderBackupFile {
  name: string
  size: number
}

export interface RecorderBackupManifest {
  version: 1
  createdAt: number
  files: RecorderBackupFile[]
}

export type RecorderBackupSkipReason = 'throttled' | 'no-source-files'

export interface RecorderBackupResult {
  ok: boolean
  skipped?: boolean
  reason?: RecorderBackupSkipReason
  /** 本次生成的备份目录名（YYYYMMDD-HHmmss） */
  name?: string
  /** 本次生成的备份目录绝对路径 */
  dir?: string
  files?: RecorderBackupFile[]
  /** 本次保留策略清理掉的旧备份目录名 */
  removed?: string[]
  error?: string
}

export interface RecorderBackup {
  /** 备份根目录 <userData>/recorder/backups */
  readonly backupsDir: string
  /** 执行一次备份（带节流与保留策略），永不抛出 */
  runBackupOnce: () => RecorderBackupResult
}

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_KEEP_DAYS = 7
const DEFAULT_MAX_BACKUPS = 10
const DEFAULT_MIN_INTERVAL_MS = DAY_MS
/** 只认自己生成的备份目录名：YYYYMMDD-HHmmss，同一秒冲突时追加 -2、-3… */
const BACKUP_DIR_RE = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-(\d+))?$/

/** 备份源：绝对路径 + 备份目录内的扁平文件名 */
interface BackupSource {
  name: string
  path: string
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地时间目录名：YYYYMMDD-HHmmss */
export function formatBackupDirName(ts: number): string {
  const d = new Date(ts)
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  )
}

/** 解析备份目录名对应的本地时间毫秒；不是合法备份目录名（或日期溢出）时返回 null */
export function parseBackupDirName(name: string): { ts: number; seq: number } | null {
  const m = BACKUP_DIR_RE.exec(name)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = Number(m[6])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
  const d = new Date(year, month - 1, day, hour, minute, second, 0)
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null
  return { ts: d.getTime(), seq: m[7] ? Number(m[7]) : 1 }
}

function backupSources(userDataDir: string): BackupSource[] {
  return [
    { name: 'config.json', path: join(userDataDir, 'config.json') },
    { name: 'rooms.json', path: join(userDataDir, 'recorder', 'rooms.json') },
    { name: 'secrets.json', path: join(userDataDir, 'recorder', 'secrets.json') },
    { name: 'history.jsonl', path: join(userDataDir, 'recorder', 'history.jsonl') },
  ]
}

interface ExistingBackup {
  name: string
  ts: number
  seq: number
}

/** 列出 backups/ 下自己生成的备份目录（忽略 .tmp-*、文件及其他未知目录），按旧到新排序 */
export function listRecorderBackups(userDataDir: string): ExistingBackup[] {
  const backupsDir = join(userDataDir, 'recorder', 'backups')
  let entries: string[]
  try {
    entries = readdirSync(backupsDir)
  } catch {
    return []
  }
  const out: ExistingBackup[] = []
  for (const name of entries) {
    const parsed = parseBackupDirName(name)
    if (!parsed) continue
    try {
      if (!statSync(join(backupsDir, name)).isDirectory()) continue
    } catch {
      continue
    }
    out.push({ name, ts: parsed.ts, seq: parsed.seq })
  }
  out.sort((a, b) => a.ts - b.ts || a.seq - b.seq)
  return out
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * 创建录播备份控制器。
 * 备份根目录：<userData>/recorder/backups
 */
export function createRecorderBackup(opts: RecorderBackupOptions): RecorderBackup {
  const userDataDir = opts.userDataDir
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const keepDays = positiveNumber(opts.keepDays, DEFAULT_KEEP_DAYS)
  const maxBackups = Math.max(1, Math.floor(positiveNumber(opts.maxBackups, DEFAULT_MAX_BACKUPS)))
  const minIntervalMs = positiveNumber(opts.minIntervalMs, DEFAULT_MIN_INTERVAL_MS)
  const recorderDir = join(userDataDir, 'recorder')
  const backupsDir = join(recorderDir, 'backups')

  function pickTargetName(ts: number, existingNames: Set<string>): string {
    const base = formatBackupDirName(ts)
    let name = base
    let seq = 2
    while (existingNames.has(name) || existsSync(join(backupsDir, name))) {
      name = `${base}-${seq}`
      seq++
    }
    return name
  }

  function applyRetention(nowTs: number, keepNewestName: string): string[] {
    const removed: string[] = []
    const all = listRecorderBackups(userDataDir)
    const keepCount = Math.max(1, maxBackups)
    const keepFromIndex = Math.max(0, all.length - keepCount)
    const cutoff = nowTs - keepDays * DAY_MS
    for (let i = 0; i < all.length; i++) {
      const item = all[i]
      if (item.name === keepNewestName) continue
      const tooOld = keepDays > 0 && item.ts < cutoff
      const overflow = i < keepFromIndex
      if (!tooOld && !overflow) continue
      try {
        rmSync(join(backupsDir, item.name), { recursive: true, force: true })
        removed.push(item.name)
      } catch {
        // 单个旧目录删不掉不影响本次备份成功
      }
    }
    return removed
  }

  function runBackupOnce(): RecorderBackupResult {
    let tmpDir = ''
    try {
      const ts = now()
      if (!Number.isFinite(ts)) return { ok: false, error: 'invalid clock' }

      // 节流：距最近一次备份不足 minIntervalMs 直接跳过
      if (minIntervalMs > 0) {
        const existing = listRecorderBackups(userDataDir)
        const latest = existing.length > 0 ? existing[existing.length - 1] : null
        if (latest && ts - latest.ts < minIntervalMs) {
          return { ok: true, skipped: true, reason: 'throttled' }
        }
      }

      // 收集存在的源文件
      const present = backupSources(userDataDir).filter((src) => {
        try {
          return existsSync(src.path) && statSync(src.path).isFile()
        } catch {
          return false
        }
      })
      if (present.length === 0) {
        return { ok: true, skipped: true, reason: 'no-source-files' }
      }

      mkdirSync(backupsDir, { recursive: true })
      const existing = listRecorderBackups(userDataDir)
      const existingNames = new Set(existing.map((e) => e.name))
      const name = pickTargetName(ts, existingNames)
      const targetDir = join(backupsDir, name)

      // 先写临时目录，全部成功后一次 rename，避免出现半成品备份目录
      const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`
      tmpDir = join(backupsDir, `.tmp-${suffix}`)
      mkdirSync(tmpDir, { recursive: false })

      const files: RecorderBackupFile[] = []
      for (const src of present) {
        const dest = join(tmpDir, src.name)
        copyFileSync(src.path, dest)
        const size = statSync(dest).size
        files.push({ name: src.name, size })
      }
      const manifest: RecorderBackupManifest = { version: 1, createdAt: ts, files }
      writeFileSync(join(tmpDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8')

      renameSync(tmpDir, targetDir)
      tmpDir = ''

      let removed: string[] = []
      try {
        removed = applyRetention(ts, name)
      } catch {
        // 保留策略失败不影响本次备份结果
      }
      return { ok: true, name, dir: targetDir, files, removed }
    } catch (err) {
      if (tmpDir) {
        try {
          rmSync(tmpDir, { recursive: true, force: true })
        } catch {
          // 临时目录清理失败也静默
        }
      }
      return { ok: false, error: errorText(err) }
    }
  }

  return { backupsDir, runBackupOnce }
}

/** 便捷纯函数：执行一次备份（等价于 createRecorderBackup(opts).runBackupOnce()） */
export function runRecorderBackupOnce(opts: RecorderBackupOptions): RecorderBackupResult {
  return createRecorderBackup(opts).runBackupOnce()
}

/** 读取某个备份目录的 manifest.json；缺失或损坏返回 null */
export function readRecorderBackupManifest(dir: string): RecorderBackupManifest | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')) as Partial<RecorderBackupManifest>
    if (!raw || typeof raw !== 'object' || raw.version !== 1) return null
    if (typeof raw.createdAt !== 'number' || !Array.isArray(raw.files)) return null
    return { version: 1, createdAt: raw.createdAt, files: raw.files as RecorderBackupFile[] }
  } catch {
    return null
  }
}
