import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => {
  const listeners: Record<string, Function[]> = {}
  return {
    exposed: {} as Record<string, any>,
    invokeImpl: async (_channel: string, ..._args: any[]): Promise<any> => ({ success: true }),
    listeners,
  }
})

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: any) => { hoisted.exposed[key] = value },
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: any[]) => hoisted.invokeImpl(channel, ...args),
    on: (channel: string, cb: Function) => {
      hoisted.listeners[channel] = hoisted.listeners[channel] || []
      hoisted.listeners[channel].push(cb)
    },
    removeListener: (channel: string, cb: Function) => {
      hoisted.listeners[channel] = (hoisted.listeners[channel] || []).filter((f) => f !== cb)
    },
  },
}))

// 真实加载 preload 模块触发 contextBridge 暴露
import '../src/preload/index'

const api: any = hoisted.exposed.api

describe('preload invokeApi 真实解包与通道转发', () => {
  beforeEach(() => {
    hoisted.invokeImpl = async () => ({ success: true, data: null })
  })

  it('contextBridge 只暴露 window.api，不暴露 electronAPI / electron', () => {
    expect(hoisted.exposed.api).toBeDefined()
    expect('electronAPI' in hoisted.exposed).toBe(false)
    expect('electron' in hoisted.exposed).toBe(false)
  })

  it('成功结果解包返回 data（对象 / undefined / null / 空串 / 0 / 数组）', async () => {
    const cases: any[] = [{ a: 1 }, undefined, null, '', 0, [1, 2, 3]]
    for (const data of cases) {
      hoisted.invokeImpl = async () => ({ success: true, data })
      expect(await api.getVideoInfo('D:/a.flv')).toEqual(data)
    }
  })

  it('失败结果抛出 message；缺省 message 时抛出「操作失败」', async () => {
    hoisted.invokeImpl = async () => ({ success: false, message: '文件不存在' })
    await expect(api.loadConfig()).rejects.toThrow('文件不存在')
    hoisted.invokeImpl = async () => ({ success: false })
    await expect(api.loadConfig()).rejects.toThrow('操作失败')
  })

  it('非标准返回格式（无 success 字段）原样返回', async () => {
    hoisted.invokeImpl = async () => ({ someField: 'value' })
    expect(await api.getNetworkInfo()).toEqual({ someField: 'value' })
  })

  it('调用通道与参数按白名单转发', async () => {
    let seenChannel = ''
    let seenArgs: any[] = []
    hoisted.invokeImpl = async (channel: string, ...args: any[]) => {
      seenChannel = channel
      seenArgs = args
      return { success: true, data: true }
    }
    await api.mergeVideos(['D:/1.flv'], 'D:/out.mp4')
    expect(seenChannel).toBe('video:merge')
    expect(seenArgs).toEqual([['D:/1.flv'], 'D:/out.mp4'])

    await api.selectFolder(false)
    expect(seenChannel).toBe('dialog:selectFolder')
    expect(seenArgs).toEqual([false])
  })

  it('onConfigUpdated / onFilesChanged 不透传原始 IpcRendererEvent，且可取消订阅', () => {
    const cb = vi.fn()
    const off = api.onConfigUpdated(cb)
    const registered = (hoisted.listeners['config:updated'] || []).slice(-1)[0]
    expect(typeof registered).toBe('function')
    registered({ sender: { id: 1 } }, 'extra')
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb.mock.calls[0].length).toBe(0) // 调用方只收到 0 个参数，没有事件对象

    off()
    expect((hoisted.listeners['config:updated'] || []).includes(registered)).toBe(false)
  })
})
