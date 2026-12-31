// notifier.test.ts - 系统通知封装：成功触发、平台不支持、调用异常降级
import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  supported: true,
  throwOnShow: false,
  shown: [] as Array<{ title?: string; body?: string; silent?: boolean }>
}))

vi.mock('electron', () => ({
  Notification: class MockNotification {
    opts: { title?: string; body?: string; silent?: boolean }
    constructor(opts: { title?: string; body?: string; silent?: boolean }) {
      this.opts = opts
    }
    static isSupported(): boolean {
      return state.supported
    }
    show(): void {
      if (state.throwOnShow) throw new Error('show failed')
      state.shown.push(this.opts)
    }
  }
}))

const { showSystemNotification } = await import('../src/main/notifier')

describe('showSystemNotification', () => {
  it('正常弹出系统通知并携带标题/正文', () => {
    state.supported = true
    state.throwOnShow = false
    state.shown.length = 0
    expect(showSystemNotification('录制完成', '标题 A')).toBe(true)
    expect(state.shown).toHaveLength(1)
    expect(state.shown[0]).toMatchObject({ title: '录制完成', body: '标题 A' })
  })

  it('平台不支持时返回 false 且不抛异常', () => {
    state.supported = false
    expect(showSystemNotification('x', 'y')).toBe(false)
  })

  it('show 抛异常时静默返回 false', () => {
    state.supported = true
    state.throwOnShow = true
    expect(showSystemNotification('x', 'y')).toBe(false)
    state.throwOnShow = false
  })
})
