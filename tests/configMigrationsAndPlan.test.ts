import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { writeFileSync, readFileSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { migrateConfigData, CURRENT_CONFIG_VERSION } from '../src/shared/configMigrations'
import { computePostMergePlan } from '../src/shared/postMergePlan'

const testDir = vi.hoisted(() => `${process.env.TEMP || '/tmp'}/vm-cfg-mig-${process.pid}-${Math.random().toString(36).slice(2)}`)

vi.mock('electron', () => ({
  app: { getPath: () => testDir }
}))

const { loadConfig, invalidateConfigCache } = await import('../src/main/config')

afterAll(() => {
  try { if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true }) } catch { /* ignore */ }
})

beforeEach(() => {
  invalidateConfigCache()
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true })
  mkdirSync(testDir, { recursive: true })
})

describe('configVersion 迁移机制', () => {
  it('v0 老配置剔除死字段 outputFileName、收敛非法范围/枚举、回退隐私可见范围，且不篡改显式 autoCleanEnabled', () => {
    const { config, changed, fromVersion } = migrateConfigData({
      outputFileName: 'old-name.mp4',
      concurrency: 99,
      maxIntervalHours: 0.01,
      uploadEngine: 'cdp',
      uploadVisibility: '全世界公开',
      autoCleanEnabled: true,
      controlPassword: 'already-scrypt-hash',
    })
    expect(fromVersion).toBe(0)
    expect(changed).toBe(true)
    expect(config.configVersion).toBe(CURRENT_CONFIG_VERSION)
    expect('outputFileName' in config).toBe(false)
    expect(config.concurrency).toBe(4)
    expect(config.maxIntervalHours).toBe(0.5)
    expect(config.uploadVisibility).toBe('仅自己可见')
    expect(config.autoCleanEnabled).toBe(true)
    expect(config.controlPassword).toBe('already-scrypt-hash')
    // v2 迁移删除浏览器扩展投稿专属字段，统一走 CDP
    expect('uploadEngine' in config).toBe(false)
    expect('pluginLinkage' in config).toBe(false)
    expect('autoCloseBrowser' in config).toBe(false)
  })

  it('v1 → v2 删除扩展投稿旧开关，保留其他所有用户开关', () => {
    const { config, changed, fromVersion } = migrateConfigData({
      configVersion: 1,
      uploadEngine: 'extension',
      pluginLinkage: true,
      autoCloseBrowser: true,
      autoOpenWebsite: true,
      autoCloseApp: false,
      runInBackground: true,
    })
    expect(fromVersion).toBe(1)
    expect(changed).toBe(true)
    expect(config.configVersion).toBe(2)
    expect('uploadEngine' in config).toBe(false)
    expect('pluginLinkage' in config).toBe(false)
    expect('autoCloseBrowser' in config).toBe(false)
    expect(config.autoOpenWebsite).toBe(true)
    expect(config.autoCloseApp).toBe(false)
    expect(config.runInBackground).toBe(true)
  })

  it('来自更高版本（configVersion 更大）的配置不强行降级版本号、不丢未知字段', () => {
    const { config, changed } = migrateConfigData({ configVersion: 99, futureKey: 'abc' })
    expect(changed).toBe(false)
    expect(config.configVersion).toBe(99)
    expect(config.futureKey).toBe('abc')
  })

  it('接入真实 loadConfig：读入无版本老配置后自动迁移并原子回写到磁盘 config.json', () => {
    writeFileSync(join(testDir, 'config.json'), JSON.stringify({ outputFileName: 'legacy', concurrency: 10, inputFolder: 'D:/in', pluginLinkage: true }), 'utf-8')
    invalidateConfigCache()
    const loaded = loadConfig()
    expect(loaded.configVersion).toBe(CURRENT_CONFIG_VERSION)
    expect(loaded.concurrency).toBe(4)
    expect(loaded.inputFolder).toBe('D:/in')
    expect('outputFileName' in loaded).toBe(false)
    expect('pluginLinkage' in loaded).toBe(false)

    const onDisk = JSON.parse(readFileSync(join(testDir, 'config.json'), 'utf-8'))
    expect(onDisk.configVersion).toBe(CURRENT_CONFIG_VERSION)
    expect('outputFileName' in onDisk).toBe(false)
    expect('pluginLinkage' in onDisk).toBe(false)
  })
})

describe('computePostMergePlan 行为矩阵与红线（表驱动覆盖组合）', () => {
  it('覆盖上下文×开关×成功数全组合的红线不变量', () => {
    let checked = 0
    for (const context of ['manual', 'autoMerge'] as const) {
      for (const website of [false, true]) {
        for (const closeA of [false, true]) {
          for (const openFolder of [false, true]) {
            for (const successCount of [0, 2]) {
              const p = computePostMergePlan({
                context,
                autoOpenWebsite: website,
                autoMergeUpload: website,
                autoCloseApp: closeA,
                autoOpenFolder: openFolder,
                outputFolder: 'D:/out',
                successCount,
              })
              checked++
              if (successCount === 0) {
                expect(p.mode).toBe('none')
                expect(p.closeAppOnDone).toBe(false)
                expect(p.openFolder).toBe(false)
              }
              if (!closeA) expect(p.closeAppOnDone).toBe(false)
              if (context === 'manual' && !website) expect(p.mode).toBe('none')
              if (context === 'autoMerge') expect(p.closeAppOnDone).toBe(false) // 无人值守定时任务绝不自动退出 App
              expect(p.openFolder).toBe(context === 'manual' && openFolder && successCount > 0)
            }
          }
        }
      }
    }
    expect(checked).toBe(32) // 2^5 种组合全量校验
  })

  it('关键场景结果与桌面 Home / 定时合并真实流程一致', () => {
    expect(computePostMergePlan({ context: 'manual', autoOpenWebsite: true, autoCloseApp: true, successCount: 1 })).toEqual({
      mode: 'cdpUpload', closeAppOnDone: true, openFolder: false,
    })
    expect(computePostMergePlan({ context: 'manual', autoOpenWebsite: false, autoCloseApp: true, successCount: 1 })).toEqual({
      mode: 'none', closeAppOnDone: false, openFolder: false,
    })
    expect(computePostMergePlan({ context: 'autoMerge', autoMergeUpload: true, autoCloseApp: true })).toEqual({
      mode: 'cdpUpload', closeAppOnDone: false, openFolder: false, // 无人值守定时任务绝不自动退出 App
    })
    expect(computePostMergePlan({ context: 'autoMerge', autoMergeUpload: false }).mode).toBe('none')
  })
})
