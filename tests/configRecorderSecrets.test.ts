// configRecorderSecrets.test.ts - 主进程 config.ts：保存时 Cookie 剥离到 secrets.json，加载时合并回内存
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, rmSync } from 'fs'

const testEnv = vi.hoisted(() => ({
  dir: `${process.env.TEMP || '/tmp'}/vm-config-secrets-${process.pid}-${Math.random().toString(36).slice(2)}`
}))

vi.mock('electron', () => ({
  app: { getPath: () => testEnv.dir }
}))

const { loadConfig, saveConfig, invalidateConfigCache, stopConfigWatcher } = await import('../src/main/config')
const { RECORDER_DEFAULTS, sanitizeRecorderConfig } = await import('../src/shared/recorderConfig')
const { getRecorderSecretsPath, loadRecorderSecrets } = await import('../src/main/recorderSecrets')

beforeEach(() => {
  stopConfigWatcher()
  invalidateConfigCache()
  if (existsSync(testEnv.dir)) rmSync(testEnv.dir, { recursive: true, force: true })
})

afterAll(() => {
  stopConfigWatcher()
  if (existsSync(testEnv.dir)) rmSync(testEnv.dir, { recursive: true, force: true })
})

describe('config.json 与 secrets.json 的 Cookie 拆分', () => {
  it('保存后 config.json 不含明文 Cookie，secrets.json 保存；加载时合并回内存并支持 *** 占位保留', () => {
    const recorder = sanitizeRecorderConfig({
      ...RECORDER_DEFAULTS,
      douyin: { ...RECORDER_DEFAULTS.douyin, cookie: 'ttwid=abc' }
    })
    expect(saveConfig({ recorder })).toBe(true)
    const disk = JSON.parse(readFileSync(`${testEnv.dir}/config.json`, 'utf-8'))
    expect(disk.recorder.douyin.cookie).toBe('')
    expect(JSON.stringify(disk)).not.toContain('ttwid=abc')
    const secretsPath = getRecorderSecretsPath(testEnv.dir)
    expect(loadRecorderSecrets(secretsPath).platformCookies.douyin).toBe('ttwid=abc')

    invalidateConfigCache()
    const loaded = loadConfig()
    expect(loaded.recorder!.douyin.cookie).toBe('ttwid=abc')

    // 接口回显占位符 *** 回写：保留已有密钥
    const masked = sanitizeRecorderConfig({ ...loaded.recorder!, douyin: { ...loaded.recorder!.douyin, cookie: '***' } })
    expect(saveConfig({ recorder: masked })).toBe(true)
    expect(loadRecorderSecrets(secretsPath).platformCookies.douyin).toBe('ttwid=abc')

    // 清空 Cookie：从 secrets 删除
    const cleared = sanitizeRecorderConfig({ ...loaded.recorder!, douyin: { ...loaded.recorder!.douyin, cookie: '' } })
    expect(saveConfig({ recorder: cleared })).toBe(true)
    expect(loadRecorderSecrets(secretsPath).platformCookies.douyin).toBeUndefined()
    const disk2 = JSON.parse(readFileSync(`${testEnv.dir}/config.json`, 'utf-8'))
    expect(disk2.recorder.douyin.cookie).toBe('')
  })
})
