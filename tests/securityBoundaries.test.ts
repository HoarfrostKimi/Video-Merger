import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { isAllowedHttpUrl } from '../src/main/httpUtils'
import { isSafeMp4FileName, isPathEqualOrUnderBases, isPathUnderBases } from '../src/main/pathUtils'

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

describe('Preload 暴露面合同（防回归）', () => {
  // 去掉行注释，避免断言命中注释里的说明文字
  const preloadSrc = readFileSync(resolve(__dirname, '../src/preload/index.ts'), 'utf-8').replace(/\/\/.*$/gm, '')

  it('不再暴露 electronAPI / window.electron / 非隔离回退分支', () => {
    expect(preloadSrc).not.toContain('@electron-toolkit/preload')
    expect(preloadSrc).not.toContain('electronAPI')
    expect(preloadSrc).not.toContain('exposeInMainWorld(\'electron\'')
    expect(preloadSrc).not.toContain('window.electron')
  })

  it('onConfigUpdated / onFilesChanged 不透传原始事件参数', () => {
    expect(preloadSrc).not.toContain("ipcRenderer.on('config:updated', callback)")
    expect(preloadSrc).not.toContain("ipcRenderer.on('files:changed', callback)")
    expect(preloadSrc).toContain("ipcRenderer.on('config:updated', listener)")
    expect(preloadSrc).toContain("ipcRenderer.on('files:changed', listener)")
  })

  it('渲染进程未使用的 deleteMergedFile / deleteSegments 桥已移除', () => {
    expect(preloadSrc).not.toContain('deleteMergedFile')
    expect(preloadSrc).not.toContain('deleteSegments')
  })
})
