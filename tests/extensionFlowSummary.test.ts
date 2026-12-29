import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => {
  const state = { failStep: '' }
  return {
    state,
    makeSteps: (exportNames: string[]) =>
      Object.fromEntries(
        exportNames.map((name) => [
          name,
          async (..._args: any[]) => {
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

vi.mock('../bilibili-extension/src/content/core/wait.js', () => ({
  sleep: async () => {},
  waitFor: async (fn: () => any) => fn() || { click() {} },
  waitForElement: async () => ({}),
  waitForElementByText: async () => ({})
}))
vi.mock('../bilibili-extension/src/content/core/find.js', () => ({
  findButtonByText: () => ({ click() {} }),
  findCardByText: () => ({}),
  toClickable: () => ({
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
    dispatchEvent: () => {}
  })
}))

const { batchUpload } = await import('../bilibili-extension/src/content/flow.js')

describe('扩展 batchUpload 返回真实成功/失败统计', () => {
  beforeEach(() => {
    mocks.state.failStep = ''
    // 供第 2 个起的「添加分P」分支使用的最小 DOM 桩
    const fakeInput: any = {
      getAttribute: () => 'video/mp4',
      dispatchEvent: () => {}
    }
    ;(globalThis as any).window = { getComputedStyle: () => ({ display: 'block' }) }
    ;(globalThis as any).document = {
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

  it('投稿或表单步骤抛错时返回 failed>0，不再向上伪装全部成功', async () => {
    mocks.state.failStep = 'stepSubmit'
    const logs: string[] = []
    const r = await batchUpload([{ name: '1.mp4' }], (m: string) => logs.push(m), '仅自己可见')
    expect(r.succeeded).toBe(0)
    expect(r.failed).toBe(1)
    expect(r.failures.length).toBe(1)
    expect(logs.join('\n')).not.toContain('===== 全部处理完成 =====')
    expect(logs.join('\n')).toContain('失败 1')
  })
})
