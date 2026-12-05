import { describe, it, expect } from 'vitest'
import { PAGE_AGENT_SOURCE } from '../src/main/biliUploader/pageAgent'
import { ANTI_THROTTLE_FLAGS } from '../src/main/biliUploader/browser'

describe('pageAgent 源码完整性', () => {
  it('是合法的 JS（能被解析）', () => {
    // 用 Function 构造器做语法检查：语法错误会在这里抛
    expect(() => new Function(PAGE_AGENT_SOURCE)).not.toThrow()
  })

  it('以 IIFE 形式执行并注册 window.__biliAgent', () => {
    // 给最小 window stub：agent 只在注册阶段访问 window，不碰 DOM
    const win: any = {}
    const prev = (globalThis as any).window
    ;(globalThis as any).window = win
    try {
      // 源码以换行开头，`return` + 换行会触发 ASI 被解析成 `return;`，必须加括号
      const fn = new Function('return (' + PAGE_AGENT_SOURCE + ')')
      expect(fn()).toBe(true)
      expect(typeof win.__biliAgent).toBe('object')
      expect(typeof win.__biliAgent.probe).toBe('function')
      expect(typeof win.__biliAgent.setTitle).toBe('function')
    } finally {
      ;(globalThis as any).window = prev
    }
  })

  it('包含全部关键探针方法', () => {
    const required = [
      'probe', 'findVideoInput', 'findCoverInputs', 'findTitleInput', 'readTitle', 'setTitle',
      'findDeclarationLabel', 'readDeclaration', 'declarationOpeners', 'findDeclarationOption',
      'findVisibility', 'findCoverEntry', 'coverDialogState', 'coverUploaded', 'findCoverConfirm',
      'findCoverClose', 'findSubmitButton', 'submitProgressShown', 'findMessageBox',
      'findAddPartButton', 'findCard', 'scrollIntoView', 'readFormErrors', 'snapshot',
    ]
    for (const m of required) {
      // 方法在对象字面量里以 `name(...)` 简写形式定义
      expect(PAGE_AGENT_SOURCE).toMatch(new RegExp(`\\b${m}\\s*\\(`))
    }
  })

  it('不含任何 setTimeout / Promise / await（等待必须由 Node 侧负责）', () => {
    // 这是 A 方案抗节流的核心约束：页面侧一旦自己等待，就重新受制于浏览器节流
    expect(PAGE_AGENT_SOURCE).not.toMatch(/setTimeout|setInterval/)
    expect(PAGE_AGENT_SOURCE).not.toMatch(/\bawait\b/)
    expect(PAGE_AGENT_SOURCE).not.toMatch(/new Promise/)
  })

  it('排除助手面板自身，避免误判为封面弹窗', () => {
    expect(PAGE_AGENT_SOURCE).toContain('bili-helper-panel')
    expect(PAGE_AGENT_SOURCE).toContain('isSelfPanel')
  })
})

describe('反节流启动参数', () => {
  it('包含全部关键开关', () => {
    expect(ANTI_THROTTLE_FLAGS).toContain('--disable-background-timer-throttling')
    expect(ANTI_THROTTLE_FLAGS).toContain('--disable-renderer-backgrounding')
    expect(ANTI_THROTTLE_FLAGS).toContain('--disable-backgrounding-occluded-windows')
    expect(ANTI_THROTTLE_FLAGS.some((f) => f.includes('IntensiveWakeUpThrottling'))).toBe(true)
  })

  it('不带自动化指纹参数（风控友好）', () => {
    for (const flag of ANTI_THROTTLE_FLAGS) {
      expect(flag).not.toContain('--enable-automation')
      expect(flag).not.toContain('--headless')
      expect(flag).not.toContain('--disable-web-security')
    }
  })
})
