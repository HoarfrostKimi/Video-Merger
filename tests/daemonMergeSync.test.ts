// daemonMergeSync.test.ts - App 关闭期间引擎自动合并日志的增量导入
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendDaemonMergeLog,
  createDaemonMergeImporter,
  getDaemonMergeLogPath,
  parseDaemonMergeLine
} from '../src/main/daemonMergeSync'

function withTmp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'vm-dm-sync-'))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

describe('daemonMergeSync 增量导入', () => {
  it('解析非法行返回 null，合法行保留字段', () => {
    expect(parseDaemonMergeLine('not json')).toBeNull()
    expect(parseDaemonMergeLine(JSON.stringify({ outputPath: 'x.mp4', at: 1 }))).toBeNull()
    const e = parseDaemonMergeLine(JSON.stringify({ at: 100, outputPath: 'out/a.mp4', filePaths: ['a.ts', 'b.ts'], title: '标题', roomId: 123 }))
    expect(e).toMatchObject({ at: 100, outputPath: 'out/a.mp4', filePaths: ['a.ts', 'b.ts'], title: '标题', roomId: '123' })
  })

  it('增量导入：只处理新条目、幂等、缺输出文件跳过、旧条目不通知', () => {
    withTmp((dir) => {
      const out = join(dir, 'out.mp4')
      writeFileSync(out, 'mp4')
      const recorded: string[][] = []
      const notified: string[] = []
      const now = 1_000_000
      const importer = createDaemonMergeImporter({
        userDataDir: dir,
        recordMergedSession: (fp) => recorded.push(fp),
        notify: (e) => notified.push(e.outputPath),
        now: () => now
      })
      // 旧条目（超过 10 分钟）：导入但不通知
      appendDaemonMergeLog(dir, { at: now - 20 * 60 * 1000, outputPath: out, filePaths: ['a.ts'], title: '旧' })
      let r = importer.runOnce()
      expect(r.imported).toBe(1)
      expect(r.notified).toBe(0)
      expect(recorded).toHaveLength(1)
      // 再次 runOnce 不重复
      r = importer.runOnce()
      expect(r.imported).toBe(0)
      expect(recorded).toHaveLength(1)
      // 新条目：导入 + 通知
      appendDaemonMergeLog(dir, { at: now, outputPath: out, filePaths: ['a.ts', 'b.ts'], title: '新' })
      writeFileSync(getDaemonMergeLogPath(dir), readFileSync(getDaemonMergeLogPath(dir), 'utf8') + '坏行\n')
      r = importer.runOnce()
      expect(r.imported).toBe(1)
      expect(r.notified).toBe(1)
      expect(recorded[1]).toEqual(['a.ts', 'b.ts'])
      expect(notified).toEqual([out])
      // 缺输出文件的条目跳过
      appendDaemonMergeLog(dir, { at: now, outputPath: join(dir, 'missing.mp4'), filePaths: ['c.ts'] })
      importer.runOnce()
      expect(recorded).toHaveLength(2)
    })
  })

  it('新实例从持久化偏移继续；日志被截断后从头重读', () => {
    withTmp((dir) => {
      const out = join(dir, 'out.mp4')
      writeFileSync(out, 'mp4')
      const seen: string[][] = []
      const make = () => createDaemonMergeImporter({ userDataDir: dir, recordMergedSession: (fp) => seen.push(fp) })
      const a = make()
      appendDaemonMergeLog(dir, { at: Date.now(), outputPath: out, filePaths: ['1.ts'] })
      expect(a.runOnce().imported).toBe(1)
      const b = make()
      expect(b.runOnce().imported).toBe(0)
      appendDaemonMergeLog(dir, { at: Date.now(), outputPath: out, filePaths: ['2.ts'] })
      expect(b.runOnce().imported).toBe(1)
      expect(seen).toEqual([['1.ts'], ['2.ts']])
      // 截断后重写更短内容：偏移重置并重新导入
      truncateSync(getDaemonMergeLogPath(dir), 0)
      appendDaemonMergeLog(dir, { at: Date.now(), outputPath: out, filePaths: ['3.ts'] })
      expect(b.runOnce().imported).toBe(1)
      expect(seen[seen.length - 1]).toEqual(['3.ts'])
    })
  })
})
