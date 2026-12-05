import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { Driver, isFatalCdpError, CONNECTION_LOST_MESSAGE } from '../src/main/biliUploader/driver'

/** 最小 CDP 连接 stub：Driver 只用到 isClosed / send / on */
function stubConn(overrides: Partial<{ isClosed: boolean }> = {}) {
  return {
    isClosed: overrides.isClosed ?? false,
    send: async () => ({}),
    on: () => () => {},
  } as any
}

function makeDriver(conn: any, logs: string[] = []) {
  return new Driver(conn, 'session-1', (m: string) => logs.push(m))
}

describe('isFatalCdpError', () => {
  it('连接断开 / target 消失 都算致命', () => {
    expect(isFatalCdpError(new Error('CDP 连接已关闭'))).toBe(true)
    expect(isFatalCdpError(new Error('CDP 连接异常: ECONNRESET'))).toBe(true)
    expect(isFatalCdpError(new Error('CDP 连接已主动关闭'))).toBe(true)
    expect(isFatalCdpError(new Error('CDP 发送失败 Page.navigate: socket hang up'))).toBe(true)
    expect(isFatalCdpError(new Error('Target closed'))).toBe(true)
    expect(isFatalCdpError(new Error('Session with given id not found.'))).toBe(true)
    expect(isFatalCdpError(new Error('Inspected target navigated or closed'))).toBe(true)
  })

  it('页面重渲染 / 单次命令超时 不算致命（继续轮询）', () => {
    expect(isFatalCdpError(new Error('页面执行异常: Cannot read properties of null'))).toBe(false)
    expect(isFatalCdpError(new Error('CDP 命令超时（30000ms）: Runtime.evaluate'))).toBe(false)
    expect(isFatalCdpError(new Error('点击目标不可见'))).toBe(false)
  })
})

describe('driver.waitFor 遇到断连必须立刻失败（2026-12-05 卡死事故）', () => {
  it('连接已关闭 → 不再调用探针，立刻抛错并带上「别关浏览器窗口」的提示', async () => {
    const logs: string[] = []
    const d = makeDriver(stubConn({ isClosed: true }), logs)
    let calls = 0
    await expect(
      d.waitFor(
        async () => {
          calls++
          return null
        },
        { timeoutMs: 60000, intervalMs: 10, timeoutMessage: '等上传完成' }
      )
    ).rejects.toThrow(/等上传完成/)
    expect(calls).toBe(0)
  })

  it('探针抛出「CDP 连接已关闭」→ 立刻抛，不再静默轮询到超时', async () => {
    const d = makeDriver(stubConn())
    let calls = 0
    const started = Date.now()
    await expect(
      d.waitFor(
        async () => {
          calls++
          throw new Error('CDP 连接已关闭')
        },
        { timeoutMs: 1800000, intervalMs: 10, timeoutMessage: '第 2 个 P 上传超时' }
      )
    ).rejects.toThrow(CONNECTION_LOST_MESSAGE)
    expect(calls).toBe(1)
    // 关键是「立刻」：不能耗满 30 分钟
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('非致命异常仍然继续轮询，成功后正常返回', async () => {
    const d = makeDriver(stubConn())
    let calls = 0
    const res = await d.waitFor(
      async () => {
        calls++
        if (calls < 3) throw new Error('页面执行异常: 元素被重建')
        return { ok: true }
      },
      { timeoutMs: 2000, intervalMs: 10 }
    )
    expect(res).toEqual({ ok: true })
    expect(calls).toBe(3)
  })

  it('非致命异常一直持续到超时 → 报错里带上最后一次探针异常', async () => {
    const d = makeDriver(stubConn())
    await expect(
      d.waitFor(
        async () => {
          throw new Error('页面执行异常: 元素被重建')
        },
        { timeoutMs: 60, intervalMs: 10, timeoutMessage: '等待表单超时' }
      )
    ).rejects.toThrow(/最后一次探针异常: 页面执行异常/)
  })
})

describe('openUploadPage 保底标签页（防止 Chrome 最后一个标签被关就退出）', () => {
  const src = readFileSync(resolve(__dirname, '../src/main/biliUploader/browser.ts'), 'utf8')

  it('先建新标签、再关旧投稿页标签', () => {
    const firstCreate = src.indexOf("Target.createTarget")
    const closeLoop = src.indexOf('Target.closeTarget')
    expect(firstCreate).toBeGreaterThan(-1)
    expect(closeLoop).toBeGreaterThan(firstCreate)
  })

  it('除投稿页外还额外建一个 about:blank 保底标签', () => {
    const matches = src.match(/Target\.createTarget/g) || []
    expect(matches.length).toBeGreaterThanOrEqual(2)
  })
})

describe('runBiliUpload 监听浏览器进程退出', () => {
  const src = readFileSync(resolve(__dirname, '../src/main/biliUploader/index.ts'), 'utf8')

  it('注册了 exit 监听并写进日志', () => {
    expect(src).toMatch(/browser\.process\.on\('exit'/)
    expect(src).toMatch(/浏览器进程已退出/)
  })
})
