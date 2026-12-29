import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => {
  const state: {
    failStep: string
    calls: string[]
    onStep: ((name: string) => void) | null
  } = { failStep: '', calls: [], onStep: null }
  return {
    state,
    makeSteps: (exportNames: string[]) =>
      Object.fromEntries(
        exportNames.map((name) => [
          name,
          async (..._args: any[]) => {
            state.calls.push(name)
            if (state.onStep) state.onStep(name)
            if (state.failStep === name) throw new Error(`${name} simulated failure`)
          }
        ])
      )
  }
})

vi.mock('../bilibili-extension/src/content/core/errorReport.js', () => ({
  logBuffer: [],
  MAX_LOG_BUFFER: 300,
  isUploading: false,
  recordError: vi.fn(),
  setCurrentStep: vi.fn(),
  setIsUploading: vi.fn(),
  runStep: (_name: string, fn: (...args: any[]) => any, ...args: any[]) => fn(...args)
}))

vi.mock('../bilibili-extension/src/content/steps/upload.js', () => mocks.makeSteps(['stepUploadFile']))
vi.mock('../bilibili-extension/src/content/steps/form.js', () =>
  mocks.makeSteps(['stepWaitForForm', 'stepSetTitle', 'stepSetDeclaration', 'stepSetVisibility'])
)
vi.mock('../bilibili-extension/src/content/steps/cover.js', () => mocks.makeSteps(['stepSetCover']))
vi.mock('../bilibili-extension/src/content/steps/submit.js', () => mocks.makeSteps(['stepSubmit']))
vi.mock('../bilibili-extension/src/content/steps/safety.js', () => ({
  dismissDraftRecoveryPrompt: vi.fn(async () => true),
  waitRiskCaptchaIfPresent: vi.fn(async () => true)
}))

vi.mock('../bilibili-extension/src/content/core/wait.js', () => ({
  sleep: async () => true,
  waitFor: async (fn: () => any) => fn() || { click() {} },
  waitForElement: async () => ({}),
  waitForElementByText: async () => ({})
}))
vi.mock('../bilibili-extension/src/content/core/find.js', () => ({
  findButtonByText: () => ({ click() {} }),
  findCardByText: () => ({ click() {} }),
  toClickable: (el: any) => el || {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
    dispatchEvent: () => {}
  }
}))

const { batchUpload } = await import('../bilibili-extension/src/content/flow.js')

describe('扩展 batchUpload 编排与真实统计', () => {
  beforeEach(() => {
    mocks.state.failStep = ''
    mocks.state.calls = []
    mocks.state.onStep = null
    const fakeInput: any = {
      getAttribute: () => 'video/mp4',
      dispatchEvent: () => {},
      click() {}
    }
    ;(globalThis as any).window = {
      getComputedStyle: () => ({ display: 'block' }),
      confirm: () => true
    }
    ;(globalThis as any).document = {
      body: { innerText: '' },
      querySelectorAll: () => [fakeInput],
      querySelector: () => fakeInput
    }
    ;(globalThis as any).HTMLInputElement = function () {}
    Object.defineProperty((globalThis as any).HTMLInputElement.prototype, 'files', {
      set() {},
      configurable: true
    })
    ;(globalThis as any).DataTransfer = class {
      items = { add() {} }
      files = []
    }
    ;(globalThis as any).Event = class {
      constructor(public type: string, public opts?: any) {}
    }
    ;(globalThis as any).MouseEvent = (globalThis as any).Event
  })

  it('全部步骤成功时 failed=0、succeeded=总数', async () => {
    const logs: string[] = []
    const r = await batchUpload([{ name: '1.mp4' }, { name: '2.mp4' }], (m: string) => logs.push(m), '仅自己可见')
    expect(r.failed, JSON.stringify(r.failures)).toBe(0)
    expect(r.succeeded).toBe(2)
    expect(r.total).toBe(2)
    expect(logs.join('\n')).toContain('全部处理完成（全部成功）')
  })

  it('首个文件在上传步骤失败（未进入页面）允许继续处理后续任务', async () => {
    mocks.state.failStep = 'stepUploadFile'
    const r = await batchUpload([{ name: '1.mp4' }, { name: '2.mp4' }], () => {}, '仅自己可见')
    // 第 1 个走 stepUploadFile 失败且未进页面；第 2 个走分P分支不受影响继续执行
    expect(r.succeeded).toBe(1)
    expect(r.failed).toBe(1)
    expect(mocks.state.calls.filter((c) => c === 'stepUploadFile').length).toBe(1)
    expect(mocks.state.calls).toContain('stepSubmit')
  })

  it('文件已进入页面队列后失败会中止后续任务防止串稿', async () => {
    mocks.state.failStep = 'stepSetTitle'
    const logs: string[] = []
    const r = await batchUpload([{ name: '1.mp4' }, { name: '2.mp4' }], (m: string) => logs.push(m), '仅自己可见')
    expect(r.succeeded).toBe(0)
    expect(r.failed).toBe(2)
    expect(mocks.state.calls.filter((c) => c === 'stepUploadFile').length).toBe(1)
    expect(logs.join('\n')).toContain('串稿')
  })

  it('draftOnly 模式跳过 stepSubmit 但仍视为成功', async () => {
    const r = await batchUpload([{ name: '1.mp4' }, { name: '2.mp4' }], () => {}, '仅自己可见', { draftOnly: true })
    expect(r.failed, JSON.stringify(r.failures)).toBe(0)
    expect(r.succeeded).toBe(2)
    expect(mocks.state.calls).not.toContain('stepSubmit')
    expect(mocks.state.calls).toContain('stepSetCover')
  })

  it('公开可见取消确认时直接返回失败且不执行任何步骤', async () => {
    ;(globalThis as any).window.confirm = () => false
    const r = await batchUpload([{ name: '1.mp4' }, { name: '2.mp4' }], () => {}, '公开可见')
    expect(r.failed).toBe(2)
    expect(r.succeeded).toBe(0)
    expect(mocks.state.calls.length).toBe(0)
  })

  it('惰性 { name, load } 队列逐个下载-上传，前一个完成后才下载下一个', async () => {
    const coverCountAtLoad: number[] = []
    let coverDone = 0
    const items = [1, 2, 3].map((n) => ({
      name: `${n}.mp4`,
      load: async () => {
        coverCountAtLoad.push(coverDone)
        return { name: `${n}.mp4` }
      }
    }))
    mocks.state.onStep = (name) => {
      if (name === 'stepSetCover') coverDone++
    }
    const r = await batchUpload(items, () => {}, '仅自己可见')
    expect(r.succeeded).toBe(3)
    // 第 1/2/3 个开始下载时，已完成的封面步骤数分别为 0/1/2，证明没有提前并行下载整批
    expect(coverCountAtLoad).toEqual([0, 1, 2])
  })

  it('外部 AbortSignal 触发后停止后续任务，未执行项计入失败', async () => {
    const ac = new AbortController()
    mocks.state.onStep = (name) => {
      if (name === 'stepSubmit') ac.abort()
    }
    const lazyLoaded: string[] = []
    const items = [1, 2, 3].map((n) => ({
      name: `${n}.mp4`,
      load: async () => {
        lazyLoaded.push(`${n}`)
        return { name: `${n}.mp4` }
      }
    }))
    const r = await batchUpload(items, () => {}, '仅自己可见', { signal: ac.signal })
    expect(lazyLoaded).toEqual(['1'])
    expect(r.succeeded).toBe(1)
    expect(r.failed).toBe(2)
    expect(r.results[1].aborted).toBe(true)
  })
})
