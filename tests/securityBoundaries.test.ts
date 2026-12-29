import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { isAllowedHttpUrl } from '../src/main/httpUtils'
import { isSafeMp4FileName, isPathEqualOrUnderBases, isPathUnderBases } from '../src/main/pathUtils'

const preloadHoisted = vi.hoisted(() => ({
  exposed: {} as Record<string, any>,
  listeners: {} as Record<string, Function[]>,
}))

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: any) => { preloadHoisted.exposed[key] = value },
  },
  ipcRenderer: {
    invoke: async () => ({}),
    on: (channel: string, cb: Function) => {
      preloadHoisted.listeners[channel] = preloadHoisted.listeners[channel] || []
      preloadHoisted.listeners[channel].push(cb)
    },
    removeListener: () => {},
  },
}))

import '../src/preload/index'

describe('安全边界辅助函数', () => {
  it('isAllowedHttpUrl 只允许 http/https，拒绝 file/javascript/自定义协议/畸形串', () => {
    expect(isAllowedHttpUrl('https://member.bilibili.com/platform/upload')).toBe(true)
    expect(isAllowedHttpUrl('http://127.0.0.1:8080/x')).toBe(true)
    expect(isAllowedHttpUrl('file:///C:/Windows/System32/calc.exe')).toBe(false)
    expect(isAllowedHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedHttpUrl('ms-settings:display')).toBe(false)
    expect(isAllowedHttpUrl('not a url')).toBe(false)
    expect(isAllowedHttpUrl('')).toBe(false)
    expect(isAllowedHttpUrl(undefined)).toBe(false)
    expect(isAllowedHttpUrl({ toString: () => 'https://a.com' })).toBe(false)
  })

  it('isSafeMp4FileName 拒绝空串、.、..、斜杠逃逸与非 mp4', () => {
    expect(isSafeMp4FileName('视频_2026-12-29.mp4')).toBe(true)
    expect(isSafeMp4FileName('a.MP4')).toBe(true)
    for (const bad of ['', '.', '..', 'a.flv', '../a.mp4', 'a/b.mp4', 'a\\b.mp4', '.', '...']) {
      // '...' 以 .mp4 结尾才算 mp4；'...' 本身不以 mp4 结尾会拒
      expect(isSafeMp4FileName(bad)).toBe(false)
    }
    expect(isPathUnderBases('', ['D:/out'])).toBe(false)
  })

  it('isPathEqualOrUnderBases 允许目录本身与子目录，拒绝父目录与无关目录', () => {
    const bases = ['D:/rec/input', 'D:/rec/output']
    expect(isPathEqualOrUnderBases('D:/rec/input', bases)).toBe(true)
    expect(isPathEqualOrUnderBases('D:/rec/input/sub/a', bases)).toBe(true)
    expect(isPathEqualOrUnderBases('D:/rec', bases)).toBe(false)
    expect(isPathEqualOrUnderBases('C:/Windows', bases)).toBe(false)
    expect(isPathEqualOrUnderBases('', bases)).toBe(false)
    expect(isPathEqualOrUnderBases(null, bases)).toBe(false)
  })
})

describe('Preload 暴露面合同（真实加载模块检查）', () => {
  const api = preloadHoisted.exposed.api

  it('只暴露受控 window.api，不再暴露 electronAPI / window.electron', () => {
    expect(Object.keys(preloadHoisted.exposed)).toEqual(['api'])
    expect(api).toBeTypeOf('object')
  })

  it('onConfigUpdated / onFilesChanged 运行时不透传原始事件参数', () => {
    const cb1 = vi.fn()
    api.onConfigUpdated(cb1)
    const l1 = preloadHoisted.listeners['config:updated'].slice(-1)[0]
    l1({ sender: { send: () => {} } }, 'payload')
    expect(cb1).toHaveBeenCalledTimes(1)
    expect(cb1.mock.calls[0]).toEqual([])

    const cb2 = vi.fn()
    api.onFilesChanged(cb2)
    const l2 = preloadHoisted.listeners['files:changed'].slice(-1)[0]
    l2({ sender: {} })
    expect(cb2.mock.calls[0]).toEqual([])
  })

  it('渲染进程未使用的高危/冗余桥已移除，依赖里不含 @electron-toolkit/preload', () => {
    expect('deleteMergedFile' in api).toBe(false)
    expect('deleteSegments' in api).toBe(false)
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf-8'))
    expect(pkg.devDependencies['@electron-toolkit/preload']).toBeUndefined()
    expect(pkg.dependencies?.['@electron-toolkit/preload']).toBeUndefined()
  })
})
