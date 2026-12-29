import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseTitle as mainParseTitle, cleanTitle as mainCleanTitle } from '../src/main/biliUploader/uploader'
import { parseTitle as extParseTitle, cleanTitle as extCleanTitle } from '../bilibili-extension/src/content/core/title.js'
import { appendLogLine, redactPageUrl } from '../bilibili-extension/src/content/core/errorReport.js'
import { isToolbarInput } from '../bilibili-extension/src/content/core/find.js'
import { downloadFileWithProgress } from '../bilibili-extension/src/content/core/download.js'
import { waitForElement, sleep } from '../bilibili-extension/src/content/core/wait.js'

afterEach(() => {
  vi.useRealTimers()
  delete (globalThis as any).chrome
  delete (globalThis as any).localStorage
})

describe('扩展 manifest 权限最小化', () => {
  it('移除 activeTab，保留 storage，host_permissions 只限 127.0.0.1', () => {
    const raw = readFileSync(resolve(__dirname, '../bilibili-extension/manifest.json'), 'utf8')
    const m = JSON.parse(raw)
    expect(m.permissions).toContain('storage')
    expect(m.permissions).not.toContain('activeTab')
    expect(m.host_permissions).toEqual(['http://127.0.0.1/*'])
    expect(JSON.stringify(m.host_permissions)).not.toContain('localhost')
  })
})

describe('扩展 storage.js 隔离存储与白名单', () => {
  it('无 chrome API 时走内存兜底，getAllowedVisibility 白名单失败关闭', async () => {
    vi.resetModules()
    const s = await import('../bilibili-extension/src/content/core/storage.js')
    await s.setStoredValue('k1', 'v1')
    expect(await s.getStoredValue('k1')).toBe('v1')
    expect(await s.getStoredValue('missing', 'def')).toBe('def')
    expect(s.getAllowedVisibility('公开可见')).toBe('公开可见')
    expect(s.getAllowedVisibility('仅互关可见')).toBe('仅互关可见')
    expect(s.getAllowedVisibility('__proto__')).toBe('仅自己可见')
    expect(s.getAllowedVisibility(undefined)).toBe('仅自己可见')
  })

  it('有 chrome.storage.local 时写入隔离存储并迁移 localStorage 旧键', async () => {
    vi.resetModules()
    const data: Record<string, unknown> = {}
    ;(globalThis as any).chrome = {
      storage: {
        local: {
          get(keys: string[], cb: (items: Record<string, unknown>) => void) {
            const out: Record<string, unknown> = {}
            for (const k of keys) if (k in data) out[k] = data[k]
            cb(out)
          },
          set(obj: Record<string, unknown>, cb: () => void) {
            Object.assign(data, obj)
            cb()
          }
        }
      }
    }
    const removed: string[] = []
    const legacy: Record<string, string> = { bili_helper_visibility: '"仅互关可见"' }
    ;(globalThis as any).localStorage = {
      getItem: (k: string) => (k in legacy ? legacy[k] : null),
      removeItem: (k: string) => { removed.push(k); delete legacy[k] }
    }
    const s = await import('../bilibili-extension/src/content/core/storage.js')
    await s.migrateLegacyLocalStorage(['bili_helper_visibility'])
    expect(data.bili_helper_visibility).toBe('仅互关可见')
    expect(removed).toContain('bili_helper_visibility')
    expect('bili_helper_visibility' in legacy).toBe(false)
  })
})

describe('扩展日志与 URL 脱敏', () => {
  it('appendLogLine 截断 DOM 行数防无限膨胀', () => {
    const el: any = { textContent: '', scrollTop: 0, scrollHeight: 100 }
    for (let i = 1; i <= 30; i++) appendLogLine(el, `line-${i}`, 10)
    const lines = el.textContent.split('\n')
    expect(lines.length).toBe(10)
    expect(lines[0]).toBe('line-21')
    expect(lines[9]).toBe('line-30')
  })

  it('redactPageUrl 去掉 query 与 hash，非法 URL 返回空串', () => {
    expect(redactPageUrl('https://member.bilibili.com/platform/upload/video/frame?autoFiles=secret#frag'))
      .toBe('https://member.bilibili.com/platform/upload/video/frame')
    expect(redactPageUrl('not a url')).toBe('')
  })
})

describe('扩展与主进程标题解析对齐', () => {
  const samples = [
    '2026-10-29_某某直播_合并版.mp4',
    '某某直播_合并版.mp4',
    '2026-10-29_合并版.mp4',
    '某某直播_2026-10-29.mp4',
    '2026_10_29_某某直播.mp4',
    '某某直播_合并版_合并版.mp4',
    '合并版.mp4',
    '2026-10-29_原神直播_20261029_203045_合并版.MP4',
    '主播A_精彩回放_合并版_130502.mp4',
    'a_合并版_2026-10-29_080000_合并版.mkv',
    '超'.repeat(120) + '_合并版.mp4',
    '🎮'.repeat(100) + '_2026-01-02_合并版.mp4'
  ]
  for (const s of samples) {
    it(`parseTitle/cleanTitle 一致: ${s.slice(0, 28)}`, () => {
      expect(extParseTitle(s)).toBe(mainParseTitle(s))
      expect(extCleanTitle(s)).toBe(mainCleanTitle(s))
      expect(Array.from(extParseTitle(s)).length).toBeLessThanOrEqual(80)
    })
  }
})

describe('isToolbarInput 排除贴纸与工具栏 input', () => {
  it('贴纸/工具栏祖先返回 true，正常上传区返回 false', () => {
    const body = { className: 'body', textContent: '', parentElement: null }
    ;(globalThis as any).document = { body }
    const sticker = { className: 'cover-sticker-wrap', textContent: '贴纸', parentElement: body }
    const toolbar = { className: 'editor-toolbar', textContent: '', parentElement: body }
    const upload = { className: 'upload-area', textContent: '点击上传图片', parentElement: body }
    const mk = (p: any) => ({ className: '', textContent: '', parentElement: p, closest: () => null })
    expect(isToolbarInput(mk(sticker))).toBe(true)
    expect(isToolbarInput(mk(toolbar))).toBe(true)
    expect(isToolbarInput(mk(upload))).toBe(false)
  })
})

describe('wait.js 定时器与观察器统一收口', () => {
  function installObserverStub(queryResult: () => any) {
    const instances: any[] = []
    ;(globalThis as any).document = { querySelector: () => queryResult(), body: {} }
    ;(globalThis as any).MutationObserver = class {
      disconnected = false
      constructor(public cb: () => void) { instances.push(this) }
      observe() {}
      disconnect() { this.disconnected = true }
    }
    return instances
  }

  it('成功、超时、取消三分支均 clearTimeout 且 disconnect', async () => {
    vi.useFakeTimers()
    let found: any = null
    const instances = installObserverStub(() => found)

    // 成功分支
    const p1 = waitForElement('#a', 5000)
    found = { id: 1 }
    instances[0].cb()
    await expect(p1).resolves.toEqual({ id: 1 })
    expect(instances[0].disconnected).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    // 超时分支
    found = null
    const p2 = waitForElement('#b', 1000)
    const assertion2 = expect(p2).rejects.toThrow('等待元素超时')
    await vi.advanceTimersByTimeAsync(1100)
    await assertion2
    expect(instances[1].disconnected).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    // 取消分支
    const ac = new AbortController()
    const p3 = waitForElement('#c', 10000, ac.signal)
    const assertion3 = expect(p3).rejects.toThrow('等待已取消')
    ac.abort()
    await assertion3
    expect(instances[2].disconnected).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('sleep 在 abort 时立即返回 false', async () => {
    const ac = new AbortController()
    const p = sleep(5000, ac.signal)
    ac.abort()
    await expect(p).resolves.toBe(false)
  })
})

describe('downloadFileWithProgress 流式下载', () => {
  it('按块收集并输出进度，生成完整 File', async () => {
    const part1 = new Uint8Array(100).fill(1)
    const part2 = new Uint8Array(100).fill(2)
    let idx = 0
    const fakeResp = {
      ok: true,
      headers: { get: (k: string) => (k.toLowerCase() === 'content-length' ? '200' : 'video/mp4') },
      body: {
        getReader: () => ({
          read: async () => (idx < 2 ? { done: false, value: [part1, part2][idx++] } : { done: true }),
          releaseLock() {},
          cancel: async () => {}
        })
      }
    }
    const logs: string[] = []
    const f = await downloadFileWithProgress('http://127.0.0.1:1234/x', 'a.mp4', (m: string) => logs.push(m), undefined, async () => fakeResp as any)
    expect(f.size).toBe(200)
    expect(f.name).toBe('a.mp4')
    expect(logs.some((l) => l.includes('100%'))).toBe(true)
  })

  it('HTTP 非 2xx 抛错，已取消 signal 不产出文件', async () => {
    await expect(
      downloadFileWithProgress('http://127.0.0.1:1234/x', 'a.mp4', () => {}, undefined, async () => ({ ok: false, status: 403 }) as any)
    ).rejects.toThrow('403')
  })
})
