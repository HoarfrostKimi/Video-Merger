import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest'
import { writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'fs'
import { join } from 'path'

const testEnv = vi.hoisted(() => ({
  dir: `${process.env.TEMP || '/tmp'}/vm-config-integrity-${process.pid}-${Math.random().toString(36).slice(2)}`
}))

vi.mock('electron', () => ({
  app: { getPath: () => testEnv.dir }
}))

const {
  loadConfig, saveConfig, invalidateConfigCache, getConfigPath,
  startConfigWatcher, stopConfigWatcher, isConfigLoadFailed
} = await import('../src/main/config')

beforeEach(() => {
  stopConfigWatcher()
  invalidateConfigCache()
  if (existsSync(testEnv.dir)) rmSync(testEnv.dir, { recursive: true, force: true })
})

afterAll(() => {
  stopConfigWatcher()
  if (existsSync(testEnv.dir)) rmSync(testEnv.dir, { recursive: true, force: true })
})

describe('B11 配置损坏保护与原子写监听', () => {
  it('损坏配置自动备份、拒绝后续空对象覆盖；写盘失败返回 false', () => {
    invalidateConfigCache()
    const p = getConfigPath()
    writeFileSync(p, '{"inputFolder":"D:/old","mergedSessions":[', 'utf-8')
    invalidateConfigCache()

    const loaded = loadConfig()
    expect(loaded).toEqual({})
    expect(isConfigLoadFailed()).toBe(true)
    const files = readdirSync(testEnv.dir)
    expect(files.some((f) => f.includes('.corrupt-') && f.endsWith('.bak'))).toBe(true)

    // 尝试 saveConfig 合并输入目录 → 必须拒绝且原文件字节不变
    const ok = saveConfig({ inputFolder: 'D:/new' })
    expect(ok).toBe(false)
    expect(readFileSync(p, 'utf-8')).toBe('{"inputFolder":"D:/old","mergedSessions":[')

    // 磁盘恢复正常后重新读盘解除损坏标志
    writeFileSync(p, JSON.stringify({ inputFolder: 'D:/recovered' }), 'utf-8')
    invalidateConfigCache()
    expect(loadConfig().inputFolder).toBe('D:/recovered')
    expect(isConfigLoadFailed()).toBe(false)
    expect(saveConfig({ concurrency: 2 })).toBe(true)
    expect(loadConfig().concurrency).toBe(2)
  })

  it('外部通过临时文件 rename 替换 config.json（Windows 原子写常见方式）能触发 watcher 回调', async () => {
    saveConfig({ inputFolder: 'D:/init' })
    let called = 0
    startConfigWatcher(() => { called++ })

    await new Promise((r) => setTimeout(r, 150)) // 等 watcher 就绪
    const p = getConfigPath()
    writeFileSync(p + '.tmp', JSON.stringify({ inputFolder: 'D:/external-new' }), 'utf-8')
    const { renameSync } = await import('fs')
    renameSync(p + '.tmp', p)

    // 防抖 500ms + rename 余量，最多等 3 秒
    const start = Date.now()
    while (called === 0 && Date.now() - start < 3000) {
      await new Promise((r) => setTimeout(r, 100))
    }
    stopConfigWatcher()
    expect(called).toBeGreaterThanOrEqual(1)
    expect(loadConfig().inputFolder).toBe('D:/external-new')
  })
})
