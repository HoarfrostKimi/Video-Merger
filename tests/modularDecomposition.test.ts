import { describe, it, expect, vi, beforeEach } from 'vitest'
import { CONFIG_LIMITS } from '../src/shared/configRules'

// Mock electron 与依赖模块，直接调用拆分出来的 IPC 注册模块进行真实 handler 行为测试
const handlers: Record<string, Function> = {}
const mockDeps = vi.hoisted(() => ({
  outputFolder: 'D:/out',
  saveDialogResult: { canceled: true } as any,
}))

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/fake-userdata', getVersion: () => '1.0.0-test', isPackaged: false },
  dialog: { showSaveDialog: async () => mockDeps.saveDialogResult },
  ipcMain: {
    handle: (channel: string, fn: Function) => { handlers[channel] = fn },
  },
}))
vi.mock('../src/main/config', () => ({
  loadConfig: () => ({ outputFolder: mockDeps.outputFolder, controlPassword: 'secret' }),
}))
vi.mock('../src/main/fileServer', () => ({
  registerFileForServe: vi.fn(async (p: string) => `http://127.0.0.1:9999/${p}`),
  registerFilesForServe: vi.fn(async (ps: string[]) => ps.map((p) => `http://127.0.0.1:9999/${p}`)),
  getUploadDone: () => false,
}))
vi.mock('../src/main/ffmpeg', () => ({
  isFfmpegAvailable: vi.fn(async () => true),
  getActiveMergeCount: () => 0,
}))

import { getMobileHtml } from '../src/main/mobilePanelHtml'
import { buildMergeTasks, findDuplicateOutputTasks, computeTotalProgress, summarizeBatchResults } from '../src/renderer/src/utils/mergeTasks'

describe('手机端 HTML 拆分独立文件模块（mobilePanel.html + client.js）', () => {
  it('输出完整页面、无残留占位符、数值范围正确且内嵌脚本语法可执行', () => {
    const html = getMobileHtml()
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).not.toContain('__MOBILE_PANEL_SCRIPT__')
    expect(html).not.toContain('__CFG_INTERVAL_MIN__')
    expect(html).toContain(`max="${CONFIG_LIMITS.concurrency.max}"`)
    const m = html.match(/<script>([\s\S]*?)<\/script>/)!
    expect(m[1].length).toBeGreaterThan(5000)
    expect(() => new Function(m[1])).not.toThrow()
  })
})

describe('mergeTasks 纯函数模块', () => {
  const folders = [{ key: 'g1', folderName: '主播A', files: [{ path: 'D:/in/a.flv' }, { path: 'D:/in/b.flv' }] }]
  const genName = () => '主播A_2026-12-29_120000'

  it('buildMergeTasks 拼路径并校验分组存在', () => {
    const t = buildMergeTasks(['g1'], folders, 'D:/out/', genName)
    expect(t).toEqual([{ taskId: 'g1', filePaths: ['D:/in/a.flv', 'D:/in/b.flv'], outputPath: 'D:/out/主播A_2026-12-29_120000.mp4', folderName: '主播A' }])
    expect(() => buildMergeTasks(['missing'], folders, 'D:/out', genName)).toThrow(/找不到分组/)
  })

  it('findDuplicateOutputTasks 与 computeTotalProgress（负值进度按 100 处理且上限 99.9）', () => {
    const tasks = buildMergeTasks(['g1'], folders, 'D:/out', genName)
    expect(findDuplicateOutputTasks(tasks, [{ name: '主播A_2026-12-29_120000.mp4' }])).toHaveLength(1)
    expect(findDuplicateOutputTasks(tasks, [{ name: 'other.mp4' }])).toHaveLength(0)
    expect(computeTotalProgress({})).toBeNull()
    expect(computeTotalProgress({ a: 50, b: -1 })).toBe(75)
    expect(computeTotalProgress({ a: 100, b: 100 })).toBe(99.9)
  })

  it('summarizeBatchResults 汇总成功/失败/部分跳过/warning 并给出真实进度比例', () => {
    const r = summarizeBatchResults(4, [
      { taskId: 'a', folderName: 'A', success: true, skippedCount: 1, warning: '跳过了1个' },
      { taskId: 'b', folderName: 'B', success: true },
      { taskId: 'c', folderName: 'C', success: false, error: 'ffmpeg err' },
      { taskId: 'd', folderName: 'D', success: false },
    ], 12345)
    expect(r.successCount).toBe(2)
    expect(r.successKeys).toEqual(['a', 'b'])
    expect(r.partialCount).toBe(1)
    expect(r.failures).toEqual([{ key: 'c', folderName: 'C', error: 'ffmpeg err' }, { key: 'd', folderName: 'D', error: '合并失败' }])
    expect(r.warnings).toEqual(['跳过了1个'])
    expect(r.progressPercent).toBe(50)
    expect(r.summary.finishedAt).toBe(12345)
  })
})

describe('拆分出的 IPC 模块行为', () => {
  beforeEach(async () => {
    for (const k of Object.keys(handlers)) delete handlers[k]
    mockDeps.outputFolder = 'D:/out'
    mockDeps.saveDialogResult = { canceled: true }
    const { registerFileServerIpc } = await import('../src/main/ipc/fileServerIpc')
    const { registerSystemInfoIpc } = await import('../src/main/ipc/systemInfoIpc')
    registerFileServerIpc()
    registerSystemInfoIpc({ getMainWindow: () => null, getRuntimeStatus: () => ({ test: true }) })
  })

  it('fileServer:register 拒绝输出目录外的路径，接受输出目录内文件', async () => {
    const outside = await handlers['fileServer:register']({}, 'D:/secret/1.mp4')
    expect(outside.success).toBe(false)
    const inside = await handlers['fileServer:register']({}, 'D:/out/a.mp4')
    expect(inside.success).toBe(true)
    expect(typeof inside.data).toBe('string')
    const badBatch = await handlers['fileServer:registerBatch']({}, 'not-array')
    expect(badBatch.success).toBe(false)
  })

  it('app:getBuildInfo 返回注入的构建信息，app:exportDiagnostics 取消保存返回 canceled:true', async () => {
    const info = await handlers['app:getBuildInfo']({})
    expect(info.success).toBe(true)
    expect(info.data.commit).toBe('vitest')
    expect(info.data.version).toBeTruthy()
    const diag = await handlers['app:exportDiagnostics']({})
    expect(diag).toEqual({ success: true, data: { canceled: true } })
  })
})
