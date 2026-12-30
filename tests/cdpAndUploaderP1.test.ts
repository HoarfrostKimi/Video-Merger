import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { isValidBrowserWsUrl } from '../src/main/biliUploader/cdp'
import { validateLaunchParams } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'
import { BiliUploader, parseTitle } from '../src/main/biliUploader/uploader'
import { PAGE_AGENT_SOURCE } from '../src/main/biliUploader/pageAgent'

describe('CDP WS 地址与启动参数白名单', () => {
  it('isValidBrowserWsUrl 只放行 ws://127.0.0.1:目标端口/devtools/browser/...', () => {
    expect(isValidBrowserWsUrl('ws://127.0.0.1:9333/devtools/browser/abc-123', 9333)).toBe(true)
    expect(isValidBrowserWsUrl('ws://evil.example.com:9333/devtools/browser/abc', 9333)).toBe(false)
    expect(isValidBrowserWsUrl('ws://127.0.0.1:9334/devtools/browser/abc', 9333)).toBe(false)
    expect(isValidBrowserWsUrl('http://127.0.0.1:9333/json', 9333)).toBe(false)
    expect(isValidBrowserWsUrl('ws://127.0.0.1:9333/other', 9333)).toBe(false)
  })

  it('validateLaunchParams 拒绝 -- 开头 startUrl 与非法端口', () => {
    expect(validateLaunchParams({}).port).toBe(9333)
    expect(() => validateLaunchParams({ startUrl: '--no-sandbox' })).toThrow(/startUrl/)
    expect(() => validateLaunchParams({ debugPort: 70000 })).toThrow(/端口/)
    expect(validateLaunchParams({ profileDirectory: '../../x' }).profileDirectory).toBe('Default')
  })
})

describe('Driver 隔离世界与方法/对象句柄生命周期', () => {
  function makeDriverForEval() {
    const calls: Array<{ method: string; params: any }> = []
    const conn: any = {
      isClosed: false,
      on: () => () => {},
      send: async (method: string, params: any) => {
        calls.push({ method, params })
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'FRAME-1' } } }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 777 }
        if (method === 'Runtime.evaluate') {
          const exp = params.expression || ''
          if (exp.startsWith('typeof window.')) return { result: { value: true } }
          if (exp === 'window.__biliAgentTarget') return { result: { objectId: 'obj-1' } }
          if (exp.includes('findCoverInputs')) return { result: { value: { ok: true, count: 1 } } }
          if (exp.includes('list[0]')) return { result: { value: true } }
          return { result: { value: { ok: true } } }
        }
        if (method === 'Runtime.callFunctionOn') return { result: { value: { ok: true, fileName: 'x', size: 1 } } }
        return {}
      }
    }
    return { d: new Driver(conn, 's1', () => {}), calls }
  }

  it('ensureAgent 后探针 evaluate 都在隔离世界 contextId 中执行', async () => {
    const { d, calls } = makeDriverForEval()
    await d.ensureAgent()
    await d.call('findVisibility', '仅自己可见')
    const evals = calls.filter((c) => c.method === 'Runtime.evaluate' && c.params.expression.includes('window.__biliAgent'))
    expect(calls.some((c) => c.method === 'Page.createIsolatedWorld')).toBe(true)
    expect(evals.length).toBeGreaterThan(0)
    for (const e of evals) expect(e.params.contextId).toBe(777)
  })

  it('拒绝非法 method 名；undefined 参数序列化正确', async () => {
    const { d, calls } = makeDriverForEval()
    await expect(d.call('x;alert(1)', 1)).rejects.toThrow(/非法探针方法名/)
    await d.call('foo', undefined)
    const lastEval = calls.filter((c) => c.method === 'Runtime.evaluate').pop()!
    expect(lastEval.params.expression).toContain('.foo(undefined)')
  })

  it('封面 setFileToInput 使用完 objectId 后调用 Runtime.releaseObject', async () => {
    const { d, calls } = makeDriverForEval()
    await d.setFileToInput(['D:/cover.jpg'], 'cover', 0)
    expect(calls.some((c) => c.method === 'Runtime.releaseObject' && c.params.objectId === 'obj-1')).toBe(true)
  })
})

describe('pageAgent 拆分为真实 JS 文件后行为与内容合同', () => {
  it('?raw 导入字符串与 pageAgentSource.js 文件内容逐字节一致', () => {
    const rawFile = readFileSync(resolve(__dirname, '../src/main/biliUploader/pageAgentSource.js'), 'utf8')
    expect(PAGE_AGENT_SOURCE).toBe(rawFile)
    expect(() => new Function(PAGE_AGENT_SOURCE)).not.toThrow()
    expect(PAGE_AGENT_SOURCE).not.toContain('clickCoverSync()')
    expect(PAGE_AGENT_SOURCE).not.toContain('findCoverSync()')
  })

  function getAgent(doc: any, win: any = {}) {
    const prevW = (globalThis as any).window
    const prevD = (globalThis as any).document
    ;(globalThis as any).window = { getComputedStyle: () => ({ cursor: 'auto', display: 'block', visibility: 'visible' }), ...win }
    ;(globalThis as any).document = doc
    new Function('return (' + PAGE_AGENT_SOURCE + ')')()
    return { agent: (globalThis as any).window.__biliAgent, restore: () => { ;(globalThis as any).window = prevW; ;(globalThis as any).document = prevD } }
  }

  it('findTaskCard 传 expectedIndex 时按位置取第 N 张卡片（1 不会误点排在前面的 10）', () => {
    const mkCard = (label: string) => ({
      tagName: 'DIV', className: '', childNodes: [],
      getAttribute: () => label, textContent: label,
      scrollIntoView: () => {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 40 })
    })
    const cards = [mkCard('10.mp4'), mkCard('1.mp4')]
    const doc = { body: { tagName: 'BODY' }, querySelectorAll: (s: string) => (s === '.task' ? cards : []) }
    const { agent, restore } = getAgent(doc)
    try {
      const r = agent.findTaskCard('1', 1)
      expect(r.ok).toBe(true)
      expect(r.index).toBe(1)
      expect(agent.findTaskCard('1', 5).ok).toBe(false) // 卡片未出现时不拿别的卡片顶替
    } finally { restore() }
  })

  it('allCardsUploaded 不被标题里的「失败」「100%」干扰，unknown 不算 settled', () => {
    const mkCard = (txt: string) => ({ innerText: txt, textContent: txt })
    const docWith = (cards: any[]) => ({ body: { tagName: 'BODY' }, querySelectorAll: (s: string) => (s === '.task' ? cards : []) })

    let ctx = getAgent(docWith([mkCard('挑战失败 100% 集锦.mp4')]))
    try {
      const r = ctx.agent.allCardsUploaded()
      expect(r.failed).toBe(0)
      expect(r.uploading).toBe(0)
      expect(r.unknown).toBe(1)
      expect(r.settled).toBe(false)
    } finally { ctx.restore() }

    ctx = getAgent(docWith([mkCard('a 上传完成'), mkCard('b 已完成')]))
    try {
      expect(ctx.agent.allCardsUploaded().settled).toBe(true)
    } finally { ctx.restore() }
  })
})

describe('parseTitle 与 runBatch 去重/失败隔离', () => {
  it('新旧 App 命名都解析成干净的「日期 标题」，最长 80 字且不残留 _HHMMSS', () => {
    expect(parseTitle('95老阿姨_2026-07-09_104016.mp4')).toBe('2026-07-09 95老阿姨')
    expect(parseTitle('2026-07-09_95老阿姨_2026-07-10_135840_合并版.mp4')).toBe('2026-07-09 95老阿姨')
    expect(parseTitle('纯视频名.flv')).toBe('纯视频名')
    expect(Array.from(parseTitle('超'.repeat(200) + '.mp4')).length).toBe(80)
  })

  function makeUploader(overrides: Record<string, any> = {}) {
    const fakeDriver: any = {
      conn: { isClosed: false },
      screenshot: async () => null,
      call: async () => ({ ok: false })
    }
    const u = new BiliUploader(fakeDriver, { visibility: '仅自己可见' }, () => {}, async () => fakeDriver as any)
    Object.assign(u as any, overrides)
    return u as any
  }

  it('同批重复路径只投一次（实例内去重）', async () => {
    const fn = vi.fn(async () => {})
    const u = makeUploader({ runSingleVideo: fn })
    const r = await u.runBatch([{ path: 'D:/a.mp4' }, { path: 'D:/a.mp4' }])
    expect(fn).toHaveBeenCalledTimes(1)
    expect(r.succeeded).toBe(1)
  })

  it('加文件后失败中止后续防串稿；文件未加入的前置失败可安全继续', async () => {
    const u1 = makeUploader({
      runSingleVideo: vi.fn(async (_t: any, res: any) => {
        if (res.steps.length === 0 && res.name === 'a.mp4') {
          res.steps.push({ step: '上传文件', ok: true })
          throw new Error('封面失败')
        }
        res.steps.push({ step: '上传文件', ok: true })
      })
    })
    const r1 = await u1.runBatch([{ path: 'D:/a.mp4', name: 'a.mp4' }, { path: 'D:/b.mp4', name: 'b.mp4' }])
    expect(r1.results[1].error).toContain('中止后续任务')

    const calls2: string[] = []
    const u2 = makeUploader({
      runSingleVideo: vi.fn(async (_t: any, res: any) => {
        calls2.push(res.name)
        if (res.name === 'a.mp4') {
          res.steps.push({ step: '上传文件', ok: false })
          throw new Error('未找到上传入口')
        }
      })
    })
    const r2 = await u2.runBatch([{ path: 'D:/a.mp4', name: 'a.mp4' }, { path: 'D:/b.mp4', name: 'b.mp4' }])
    expect(calls2).toEqual(['a.mp4', 'b.mp4'])
    expect(r2.succeeded).toBe(1)
  })
})
