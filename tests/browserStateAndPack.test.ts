import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { enableBackgroundMode } from '../src/main/biliUploader/browserState'

let root = ''
let appRoot = ''
let ownedDir = ''
let dailyDir = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'vm-localstate-test-'))
  appRoot = join(root, 'app-userdata')
  ownedDir = join(appRoot, 'bili-profile')
  dailyDir = join(root, 'daily-chrome-user-data')
  mkdirSync(ownedDir, { recursive: true })
  mkdirSync(dailyDir, { recursive: true })
})

afterEach(() => {
  if (existsSync(root)) rmSync(root, { recursive: true, force: true })
})

describe('enableBackgroundMode Local State 安全写入', () => {
  it('只允许修改 App 自有 bili-profile，保留 os_crypt 等原字段并生成备份、不留临时文件', () => {
    const original = JSON.stringify({
      os_crypt: { encrypted_key: 'SECRET_KEY_PLACEHOLDER' },
      profile: { info_cache: { Default: { name: '用户' } } },
      background_mode: { enabled: false, other: 1 }
    })
    writeFileSync(join(ownedDir, 'Local State'), original, 'utf-8')

    expect(enableBackgroundMode(ownedDir, appRoot)).toBe(true)
    const updated = JSON.parse(readFileSync(join(ownedDir, 'Local State'), 'utf-8'))
    expect(updated.background_mode.enabled).toBe(true)
    expect(updated.background_mode.other).toBe(1)
    expect(updated.os_crypt.encrypted_key).toBe('SECRET_KEY_PLACEHOLDER')
    expect(updated.profile.info_cache.Default.name).toBe('用户')
    expect(existsSync(join(ownedDir, 'Local State.vm-bak'))).toBe(true)
    expect(readFileSync(join(ownedDir, 'Local State.vm-bak'), 'utf-8')).toBe(original)
    expect(readdirSync(ownedDir).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('未传 appUserDataRoot 或目标是自定义/日常浏览器目录时一律拒绝且不修改文件', () => {
    const original = JSON.stringify({ os_crypt: { encrypted_key: 'KEEP_ME' }, background_mode: { enabled: false } })
    writeFileSync(join(dailyDir, 'Local State'), original, 'utf-8')

    expect(enableBackgroundMode(dailyDir, appRoot)).toBe(false)
    expect(enableBackgroundMode(dailyDir, undefined)).toBe(false)
    expect(enableBackgroundMode(ownedDir, undefined)).toBe(false)
    expect(readFileSync(join(dailyDir, 'Local State'), 'utf-8')).toBe(original)
  })

  it('Local State JSON 解析失败或根值非对象时原文件一字节不动（绝不置 {} 覆写）', () => {
    const corruptSamples = [
      '{"os_crypt":{"encrypted_key":"abc"', // 半截 JSON
      'null',
      '[1,2,3]',
      '12345'
    ]
    for (const sample of corruptSamples) {
      const file = join(ownedDir, 'Local State')
      writeFileSync(file, sample, 'utf-8')
      expect(enableBackgroundMode(ownedDir, appRoot)).toBe(false)
      expect(readFileSync(file, 'utf-8')).toBe(sample)
    }
  })

  it('已开启 background_mode.enabled=true 时不重复写文件', () => {
    const text = '{"background_mode":{"enabled":true},"marker":"unchanged"}'
    writeFileSync(join(ownedDir, 'Local State'), text, 'utf-8')
    expect(enableBackgroundMode(ownedDir, appRoot)).toBe(true)
    expect(readFileSync(join(ownedDir, 'Local State'), 'utf-8')).toBe(text)
  })
})

describe('electron-builder 配置私钥排除合同', () => {
  it('electron-builder.yml 与 pack.yml 都排除 *.pem、*.crx、bilibili-extension/**', () => {
    for (const file of ['electron-builder.yml', 'electron-builder.pack.yml']) {
      const text = readFileSync(join(process.cwd(), file), 'utf-8')
      expect(text).toContain("'!bilibili-extension/**'")
      expect(text).toContain("'!*.crx'")
      expect(text).toContain("'!*.pem'")
    }
  })
})
