import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, rmSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { autoCleanupOldFiles, listVideoFiles, type CleanupDeps } from '../src/main/cleanup'
import { decideOldUploadTab } from '../src/main/biliUploader/browser'
import { PAGE_AGENT_SOURCE } from '../src/main/biliUploader/pageAgent'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'vm-p0-redline-'))
})
afterEach(() => {
  if (existsSync(root)) rmSync(root, { recursive: true, force: true })
})

function makeCleanupDeps(cfg: Record<string, any>, trashImpl?: (p: string) => Promise<void>) {
  const trashSpy = vi.fn(trashImpl || (async () => {}))
  const deps: CleanupDeps = {
    loadConfig: () => cfg as any,
    saveConfig: vi.fn(),
    isMerging: () => false,
    getUploadingMp4Paths: () => [],
    scanMergedFolder: async () => [],
    trashFile: trashSpy,
    onFilesChanged: vi.fn()
  }
  return { deps, trashSpy }
}

describe('B8 自动清理红线：显式开启才执行、走回收站而非永久 unlink、路径大小写排除', () => {
  function makeOldSegment(name: string): string {
    const d = new Date(Date.now() - 30 * 24 * 3600 * 1000)
    const pad = (n: number) => String(n).padStart(2, '0')
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}-000`
    const file = join(root, `${date} ${time} ${name}.flv`)
    writeFileSync(file, 'fake flv')
    const oldSec = (Date.now() - 30 * 24 * 3600 * 1000) / 1000
    utimesSync(file, oldSec, oldSec)
    return file
  }

  it('autoCleanEnabled 为 undefined 或 false 时不执行任何删除', async () => {
    for (const flag of [undefined, false]) {
      const f = makeOldSegment('主播A')
      const { deps, trashSpy } = makeCleanupDeps({ inputFolder: root, autoCleanEnabled: flag, autoCleanDays: 7 })
      const r = await autoCleanupOldFiles(deps)
      expect(r).toEqual({ segments: 0, mp4: 0 })
      expect(trashSpy).not.toHaveBeenCalled()
      expect(existsSync(f)).toBe(true)
    }
  })

  it('autoCleanEnabled === true 时调用注入的 trashFile（回收站），不直接永久 unlink', async () => {
    const f = makeOldSegment('主播B')
    // fake trash 只记录、不把文件从磁盘抹掉：若实现直接 fs.unlink 文件就会消失
    const { deps, trashSpy } = makeCleanupDeps(
      { inputFolder: root, autoCleanEnabled: true, autoCleanDays: 7, maxIntervalHours: 2.5 },
      async () => {}
    )
    const r = await autoCleanupOldFiles(deps)
    expect(r.segments).toBe(1)
    expect(trashSpy).toHaveBeenCalledWith(f)
    expect(existsSync(f)).toBe(true) // 未被 unlink 永久删除
  })

  it('listVideoFiles 的 exclude 比较对 Windows 大小写变体生效', async () => {
    const outSub = join(root, 'out')
    mkdirSync(outSub)
    writeFileSync(join(outSub, '2026-01-01 00-00-00-000 A.flv'), 'x')
    const caseVariant = join(root, 'OUT') // 仅大小写不同
    const listed = await listVideoFiles(root, /\.flv$/i, { exclude: [caseVariant] })
    expect(listed).toEqual([])
  })
})

describe('B16 decideOldUploadTab 活动状态优先于 landed', () => {
  const base = { url: 'https://member.bilibili.com/platform/upload/video/frame', cards: 0, uploading: 0, waiting: 0, failed: 0, waitAuto: false, submitting: false, landed: false, hasUploadPrompt: false }

  it('landed 同时仍在传/排队/提交中/等自动提交时一律保留旧标签', () => {
    expect(decideOldUploadTab({ ...base, landed: true, uploading: 1 }).close).toBe(false)
    expect(decideOldUploadTab({ ...base, landed: true, waiting: 1 }).close).toBe(false)
    expect(decideOldUploadTab({ ...base, landed: true, submitting: true }).close).toBe(false)
    expect(decideOldUploadTab({ ...base, landed: true, waitAuto: true }).close).toBe(false)
    expect(decideOldUploadTab(null).close).toBe(false)
  })

  it('无活动任务且已落地才关闭；普通在传保留', () => {
    expect(decideOldUploadTab({ ...base, landed: true }).close).toBe(true)
    expect(decideOldUploadTab({ ...base, uploading: 2 }).close).toBe(false)
    expect(decideOldUploadTab({ ...base, cards: 2 }).close).toBe(false)
  })
})

describe('B17 pageAgent findVisibility 主路径与兜底都不误判 inactive/unchecked', () => {
  const prevWindow = (globalThis as any).window
  const prevDocument = (globalThis as any).document

  function runProbe(findMode: 'main' | 'fallback', containerCls: string, boxCls: string): any {
    const win: any = {}
    ;(globalThis as any).window = win
    new Function('return (' + PAGE_AGENT_SOURCE + ')')()

    const rect = { left: 0, top: 0, width: 200, height: 30 }
    const box = { className: boxCls }
    const container: any = {
      className: containerCls,
      getBoundingClientRect: () => rect,
      scrollIntoView: () => {},
      querySelector: (sel: string) => (sel === '.check-radio-v2-box' ? box : null),
      classList: {
        contains: (c: string) => containerCls.split(/\s+/).includes(c)
      }
    }
    const fallbackEl: any = {
      childNodes: [{ nodeType: 3, nodeValue: '仅自己可见' }],
      parentElement: container,
      getBoundingClientRect: () => rect,
      scrollIntoView: () => {},
      closest: (sel: string) => (sel === '.check-radio-v2-container' ? container : null)
    }
    const span = { textContent: '仅自己可见', closest: () => container }

    ;(globalThis as any).document = {
      body: { innerText: '', textContent: '' },
      querySelectorAll: (sel: string) => {
        if (sel === '.check-radio-v2-name') return findMode === 'main' ? [span] : []
        if (sel === 'div, span, label') return findMode === 'fallback' ? [fallbackEl] : []
        return []
      },
      querySelector: () => null
    }

    try {
      return win.__biliAgent.findVisibility('仅自己可见')
    } finally {
      ;(globalThis as any).window = prevWindow
      ;(globalThis as any).document = prevDocument
    }
  }

  it('主路径 inactive/unchecked 为 false，box-checked/active 为 true', () => {
    expect(runProbe('main', 'check-radio-v2-container inactive', 'check-radio-v2-box').active).toBe(false)
    expect(runProbe('main', 'check-radio-v2-container', 'check-radio-v2-box check-radio-v2-box-unchecked').active).toBe(false)
    expect(runProbe('main', 'check-radio-v2-container active', 'check-radio-v2-box').active).toBe(true)
    expect(runProbe('main', 'check-radio-v2-container', 'check-radio-v2-box check-radio-v2-box-checked').active).toBe(true)
  })

  it('兜底路径 inactive/unchecked 为 false，box-checked 为 true', () => {
    expect(runProbe('fallback', 'check-radio-v2-container inactive', 'check-radio-v2-box').active).toBe(false)
    expect(runProbe('fallback', 'check-radio-v2-container', 'check-radio-v2-box unchecked').active).toBe(false)
    expect(runProbe('fallback', 'check-radio-v2-container', 'check-radio-v2-box check-radio-v2-box-checked').active).toBe(true)
  })
})

describe('B2 Home 插件完成轮询不被 handleMerge finally 提前清除', () => {
  it('handleMerge finally 只清合并计时器；自动关闭走 forceQuit 真退出', () => {
    // Home.tsx 已拆成 hooks，合并控制逻辑在 hooks/useMergeController.ts
    const src = readFileSync(join(process.cwd(), 'src/renderer/src/hooks/useMergeController.ts'), 'utf-8').replace(/\/\/.*$/gm, '')
    const start = src.indexOf('const handleMerge')
    const end = src.indexOf('const handleRetryFailed')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const block = src.slice(start, end)
    const fin = block.slice(block.lastIndexOf('} finally {'))
    expect(fin).not.toContain('pluginPollTimerRef')
    expect(block).toContain('window.api.forceQuit()')
    // 不依赖 window.close() 触发系统托盘隐藏
    expect(block).not.toContain('window.close()')
  })
})
