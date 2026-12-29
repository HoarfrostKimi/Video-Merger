import { describe, it, expect } from 'vitest'
import { sanitizeConfigPatch } from '../src/main/configUtils'
import { isPathUnderBases } from '../src/main/pathUtils'
import { resolve } from 'path'

/**
 * 配置写入校验合同：IPC config:save 与手机端 POST /api/config 共用。
 * 回归背景：此前两端都把任意对象直接 spread 进配置——未知键、非法类型、
 * 越界数值（autoCleanDays=0、controlPort=80）都能写进磁盘；HTTP 端还能改控制密码。
 */

describe('sanitizeConfigPatch', () => {
  it('未知键丢弃，已知合法键保留', () => {
    const r = sanitizeConfigPatch({ darkMode: true, evilKey: 'x', outputFolder: 'D:/out' })
    expect(r).toEqual({ darkMode: true, outputFolder: 'D:/out' })
  })

  it('类型不对的键丢弃，不影响其他键', () => {
    const r = sanitizeConfigPatch({ darkMode: 'yes', autoCleanDays: '7', concurrency: 3 })
    expect(r).toEqual({ concurrency: 3 })
  })

  it('数值钳制：autoCleanDays 下限 1、concurrency 上限 4、controlPort 范围', () => {
    const r = sanitizeConfigPatch({ autoCleanDays: 0, concurrency: 99, controlPort: 80 })
    expect(r.autoCleanDays).toBe(1)
    expect(r.concurrency).toBe(4)
    expect(r.controlPort).toBe(1024)
    expect(sanitizeConfigPatch({ autoCleanDays: 9999 }).autoCleanDays).toBe(365)
    expect(sanitizeConfigPatch({ controlPort: 70000 }).controlPort).toBe(65535)
  })

  it('autoMergeTime 仅接受 HH:mm', () => {
    expect(sanitizeConfigPatch({ autoMergeTime: '03:00' }).autoMergeTime).toBe('03:00')
    expect(sanitizeConfigPatch({ autoMergeTime: '25:00' })).toEqual({})
    expect(sanitizeConfigPatch({ autoMergeTime: '3点' })).toEqual({})
  })

  it('uploadEngine 仅接受 extension/cdp', () => {
    expect(sanitizeConfigPatch({ uploadEngine: 'cdp' }).uploadEngine).toBe('cdp')
    expect(sanitizeConfigPatch({ uploadEngine: 'hack' })).toEqual({})
  })

  it('HTTP 模式严格白名单：只放行移动端 7 个设置键，路径/密码/引擎/端口等一律丢弃', () => {
    const r = sanitizeConfigPatch(
      {
        maxIntervalHours: 3, concurrency: 2, pluginLinkage: true,
        autoOpenFolder: true, autoOpenWebsite: false, autoCloseApp: false, runInBackground: true,
        controlPassword: 'newpass', mergedSessions: [],
        biliBrowserPath: 'C:/evil.exe', biliProfileDir: 'C:/p', outputFolder: 'D:/other',
        inputFolder: 'D:/in', uploadEngine: 'cdp', controlPort: 9999, biliDebugPort: 1234,
        hiddenFolderKeys: ['x'], autoCleanEnabled: false, darkMode: true
      },
      { http: true }
    )
    expect(r).toEqual({
      maxIntervalHours: 3, concurrency: 2, pluginLinkage: true,
      autoOpenFolder: true, autoOpenWebsite: false, autoCloseApp: false, runInBackground: true
    })
  })

  it('controlPassword 的脱敏占位 *** 不覆盖旧密码；IPC 模式允许改密码与 mergedSessions', () => {
    expect(sanitizeConfigPatch({ controlPassword: '***' })).toEqual({})
    const patch = { controlPassword: 'newpass', mergedSessions: [], runInBackground: true }
    const d = sanitizeConfigPatch(patch)
    expect(d.controlPassword).toBe('newpass')
    expect(d.mergedSessions).toEqual([])
  })

  it('mergedSessions 元素结构校验', () => {
    const good = { date: '2026-12-01', title: 'A', startTs: 1, endTs: 2, mergedAt: 3 }
    expect(sanitizeConfigPatch({ mergedSessions: [good] }).mergedSessions).toEqual([good])
    expect(sanitizeConfigPatch({ mergedSessions: [{ date: 'x' }] })).toEqual({})
  })

  it('非对象输入 → 空补丁', () => {
    expect(sanitizeConfigPatch(null)).toEqual({})
    expect(sanitizeConfigPatch('x')).toEqual({})
    expect(sanitizeConfigPatch([1, 2])).toEqual({})
  })
})

describe('isPathUnderBases', () => {
  const base = resolve('D:/rec/input')
  const out = resolve('D:/rec/output')

  it('目录内文件 → 允许（含子目录）', () => {
    expect(isPathUnderBases(resolve(base, '主播A', 'a.flv'), [base, out])).toBe(true)
    expect(isPathUnderBases(resolve(out, 'x.mp4'), [base, out])).toBe(true)
  })

  it('目录本身 / 目录外 / .. 逃逸 → 拒绝', () => {
    expect(isPathUnderBases(base, [base])).toBe(false)
    expect(isPathUnderBases(resolve('C:/Windows/system32/cmd.exe'), [base, out])).toBe(false)
    expect(isPathUnderBases(resolve(base, '../other/a.flv'), [base, out])).toBe(false)
  })

  it('空路径 / 空 bases → 拒绝', () => {
    expect(isPathUnderBases('', [base])).toBe(false)
    expect(isPathUnderBases(resolve(base, 'a.flv'), [])).toBe(false)
    expect(isPathUnderBases(resolve(base, 'a.flv'), [undefined])).toBe(false)
  })
})