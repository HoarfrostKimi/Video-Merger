import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Driver, isFatalCdpError, CONNECTION_LOST_MESSAGE } from '../src/main/biliUploader/driver'
import { decideOldUploadTab, validateLaunchParams, openUploadPage } from '../src/main/biliUploader/browser'
import { CdpConnection, fetchBrowserWsUrl, listTargets } from '../src/main/biliUploader/cdp'

vi.mock('../src/main/biliUploader/cdp', async (importOriginal) => {
  const mod: any = await importOriginal()
  return {
    ...mod,
    fetchBrowserWsUrl: vi.fn(async () => 'ws://127.0.0.1:9333/devtools/browser/mock-ws'),
    listTargets: vi.fn(async () => []),
    CdpConnection: {
      ...mod.CdpConnection,
      connect: vi.fn(),
    },
  }
})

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

beforeEach(() => {
  vi.mocked(fetchBrowserWsUrl).mockClear()
  vi.mocked(listTargets).mockReset()
  vi.mocked(CdpConnection.connect).mockReset()
})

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

describe('driver.waitFor 遇到断连必须立刻失败', () => {
  it('连接已关闭 → 不再调用探针，立刻抛错', async () => {
    const d = makeDriver(stubConn({ isClosed: true }))
    let calls = 0
    await expect(
      d.waitFor(async () => { calls++; return null }, { timeoutMs: 60000, intervalMs: 10, timeoutMessage: '等上传完成' })
    ).rejects.toThrow(/等上传完成/)
    expect(calls).toBe(0)
  })

  it('探针抛出「CDP 连接已关闭」→ 立刻抛，不再静默轮询到超时', async () => {
    const d = makeDriver(stubConn())
    let calls = 0
    const started = Date.now()
    await expect(
      d.waitFor(async () => { calls++; throw new Error('CDP 连接已关闭') }, { timeoutMs: 1800000, intervalMs: 10, timeoutMessage: '第 2 个 P 上传超时' })
    ).rejects.toThrow(CONNECTION_LOST_MESSAGE)
    expect(calls).toBe(1)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('非致命异常仍然继续轮询，成功后正常返回', async () => {
    const d = makeDriver(stubConn())
    let calls = 0
    const res = await d.waitFor(async () => {
      calls++
      if (calls < 3) throw new Error('页面执行异常: 元素被重建')
      return { ok: true }
    }, { timeoutMs: 2000, intervalMs: 10 })
    expect(res).toEqual({ ok: true })
    expect(calls).toBe(3)
  })

  it('非致命异常一直持续到超时 → 报错里带上最后一次探针异常', async () => {
    const d = makeDriver(stubConn())
    await expect(
      d.waitFor(async () => { throw new Error('页面执行异常: 元素被重建') }, { timeoutMs: 60, intervalMs: 10, timeoutMessage: '等待表单超时' })
    ).rejects.toThrow(/最后一次探针异常: 页面执行异常/)
  })
})

describe('decideOldUploadTab 保守回收策略（纯函数行为）', () => {
  const base = { url: '', cards: 1, uploading: 0, waiting: 0, failed: 0, waitAuto: false, submitting: false, landed: false, hasUploadPrompt: false }

  it('读不到状态 / 上传中 / 排队 / 提交中 / 等待自动提交时一律保留（即使 landed 也不误关）', () => {
    expect(decideOldUploadTab(null).close).toBe(false)
    expect(decideOldUploadTab({ ...base, uploading: 1, landed: true }).close).toBe(false)
    expect(decideOldUploadTab({ ...base, waiting: 1 }).close).toBe(false)
    expect(decideOldUploadTab({ ...base, submitting: true, landed: true }).close).toBe(false)
    expect(decideOldUploadTab({ ...base, waitAuto: true, landed: true }).close).toBe(false)
    expect(decideOldUploadTab({ ...base, cards: 2, landed: false }).close).toBe(false)
  })

  it('已投稿完成且无活动任务可关；正文为空/读不到、或不像干净上传首页时保守保留', () => {
    expect(decideOldUploadTab({ ...base, cards: 0, landed: true }).close).toBe(true)
    expect(decideOldUploadTab({ ...base, cards: 0 }).close).toBe(false)
    expect(decideOldUploadTab({ ...base, cards: 0, hasUploadPrompt: true }).close).toBe(true)
  })

  it('validateLaunchParams 拒绝 -- 开头 startUrl 与非法端口', () => {
    expect(validateLaunchParams({}).port).toBe(9333)
    expect(() => validateLaunchParams({ startUrl: '--no-sandbox' })).toThrow(/startUrl/)
    expect(() => validateLaunchParams({ debugPort: 70000 })).toThrow(/端口/)
  })
})

describe('openUploadPage 真实 CDP 命令行为（mock 连接）', () => {
  function makeFakeConn(handlers: Record<string, (params: any, sid?: string) => any> = {}) {
    const sent: Array<{ method: string; params: any; sid?: string }> = []
    const listeners = new Map<string, Function[]>()
    const conn: any = {
      sent,
      closed: 0,
      isClosed: false,
      on: (ev: string, cb: Function) => {
        const arr = listeners.get(ev) || []
        arr.push(cb)
        listeners.set(ev, arr)
        return () => { listeners.set(ev, (listeners.get(ev) || []).filter((x) => x !== cb)) }
      },
      send: async (method: string, params: any = {}, sid?: string) => {
        sent.push({ method, params, sid })
        if (handlers[method]) return handlers[method](params, sid)
        if (method === 'Target.createTarget') return { targetId: 'new-target' }
        if (method === 'Target.attachToTarget') return { sessionId: `sess-${params.targetId}` }
        return {}
      },
      close: () => { conn.closed++ },
    }
    return conn
  }

  it('先建新标签再关旧标签、只建 1 个标签；保留在传旧页与用户普通页；不清 origin 存储也不 reload', async () => {
    const targets = [
      { id: 'old-blank', type: 'page', url: 'about:blank' },
      { id: 'old-busy', type: 'page', url: 'https://member.bilibili.com/platform/upload/video/frame' },
      { id: 'user-video', type: 'page', url: 'https://www.bilibili.com/video/BV1xx' },
      { id: 'old-idle', type: 'page', url: 'https://member.bilibili.com/platform/upload/video/frame' },
      { id: 'old-waitauto', type: 'page', url: 'https://member.bilibili.com/platform/upload/video/frame' },
    ]
    vi.mocked(listTargets).mockResolvedValue(targets as any)
    const conn = makeFakeConn({
      'Runtime.evaluate': (_p: any, sid?: string) => {
        // old-busy 报 1 个上传中；old-idle 是干净「点击上传」首页；
        // old-waitauto 是早投后「等待视频上传完后会自动提交」页（必须保留，绝不能误关）
        if (sid === 'sess-old-busy') {
          return { result: { value: { url: '', cards: 1, uploading: 1, waiting: 0, failed: 0, waitAuto: false, submitting: false, landed: false } } }
        }
        if (sid === 'sess-old-waitauto') {
          return { result: { value: { url: '', cards: 0, uploading: 0, waiting: 0, failed: 0, waitAuto: true, submitting: false, landed: false, hasUploadPrompt: false } } }
        }
        if (sid === 'sess-old-idle') {
          return { result: { value: { url: '', cards: 0, uploading: 0, waiting: 0, failed: 0, waitAuto: false, submitting: false, landed: false, hasUploadPrompt: true } } }
        }
        return { result: { value: { error: 'empty-body' } } }
      }
    })
    vi.mocked(CdpConnection.connect).mockResolvedValue(conn as any)

    const res = await openUploadPage(9333, 'https://member.bilibili.com/platform/upload/video/frame', () => {}, true)
    expect(res.targetId).toBe('new-target')

    const creates = conn.sent.filter((c: any) => c.method === 'Target.createTarget')
    expect(creates.length).toBe(1)
    const firstCloseIdx = conn.sent.findIndex((c: any) => c.method === 'Target.closeTarget')
    const createIdx = conn.sent.findIndex((c: any) => c.method === 'Target.createTarget')
    expect(createIdx).toBeLessThan(firstCloseIdx)

    const closedIds = conn.sent.filter((c: any) => c.method === 'Target.closeTarget').map((c: any) => c.params.targetId)
    expect(closedIds).toContain('old-blank')
    expect(closedIds).toContain('old-idle')
    expect(closedIds).not.toContain('old-busy')
    expect(closedIds).not.toContain('old-waitauto')
    expect(closedIds).not.toContain('user-video')
    expect(closedIds).not.toContain('new-target')

    const methods = conn.sent.map((c: any) => c.method)
    expect(methods).not.toContain('Storage.clearDataForOrigin')
    expect(methods).not.toContain('Page.reload')
    expect(methods).toContain('Page.navigate')
  })

  it('中途 Page.navigate 失败时关闭刚建的新标签并关闭 CDP 连接', async () => {
    vi.mocked(listTargets).mockResolvedValue([])
    const conn = makeFakeConn({
      'Page.navigate': () => { throw new Error('nav boom') }
    })
    vi.mocked(CdpConnection.connect).mockResolvedValue(conn as any)

    await expect(openUploadPage(9333, 'https://member.bilibili.com/platform/upload/video/frame')).rejects.toThrow('nav boom')
    const closedIds = conn.sent.filter((c: any) => c.method === 'Target.closeTarget').map((c: any) => c.params.targetId)
    expect(closedIds).toContain('new-target')
    expect(conn.closed).toBe(1)
  })
})

describe('Driver 文件注入真实 CDP 序列', () => {
  function makeSendStub() {
    const sent: Array<{ method: string; params: any }> = []
    const listeners: Record<string, Function[]> = {}
    const conn: any = {
      isClosed: false,
      sent,
      on: (ev: string, cb: Function) => {
        listeners[ev] = listeners[ev] || []
        listeners[ev].push(cb)
        return () => { listeners[ev] = listeners[ev].filter((f) => f !== cb) }
      },
      emit: (ev: string, payload: any, sid?: string) => {
        for (const cb of listeners[ev] || []) cb(payload, sid)
      },
      send: async (method: string, params: any = {}) => {
        sent.push({ method, params })
        if (method === 'Runtime.evaluate') {
          const exp = params.expression || ''
          if (exp.includes('findCoverInputs(')) return { result: { value: { ok: true, count: 1 } } }
          if (exp === 'window.__biliAgentTarget') return { result: { objectId: 'obj-cover-1' } }
          if (exp.includes('window.__biliAgentTarget = el')) return { result: { value: true } }
          return { result: { value: true } }
        }
        if (method === 'Runtime.callFunctionOn') return { result: { value: { ok: true, fileName: 'c.jpg', size: 100 } } }
        return {}
      }
    }
    return conn
  }

  it('视频路径走真 file chooser（backendNodeId），绝不伪造 input/change 事件；结束后关闭 chooser 拦截', async () => {
    const conn = makeSendStub()
    const d = makeDriver(conn)
    d.sleep = async () => {}
    ;(d as any).eval = async () => ({ x: 50, y: 50, w: 100, h: 40, visible: true })
    ;(d as any).clickRect = async () => {
      conn.emit('Page.fileChooserOpened', { backendNodeId: 888 }, 'session-1')
    }

    await d.setFileToInput(['D:/a.mp4'], 'video')
    const setCalls = conn.sent.filter((c: any) => c.method === 'DOM.setFileInputFiles')
    expect(setCalls.length).toBe(1)
    expect(setCalls[0].params).toEqual({ files: ['D:/a.mp4'], backendNodeId: 888 })
    expect(conn.sent.some((c: any) => c.method === 'Runtime.callFunctionOn')).toBe(false)

    const intercepts = conn.sent.filter((c: any) => c.method === 'Page.setInterceptFileChooserDialog')
    expect(intercepts[0].params.enabled).toBe(true)
    expect(intercepts[intercepts.length - 1].params.enabled).toBe(false)
  })

  it('视频 file chooser 失败时宁可报错也不退回「写 input + 伪造 change」', async () => {
    const conn = makeSendStub()
    const d = makeDriver(conn)
    d.sleep = async () => {}
    ;(d as any).setVideoViaFileChooser = async () => false

    await expect(d.setFileToInput(['D:/a.mp4'], 'video')).rejects.toThrow(/伪造事件/)
    expect(conn.sent.some((c: any) => c.method === 'DOM.setFileInputFiles')).toBe(false)
  })

  it('封面路径：setFileInputFiles 后才补发 input/change，用完释放 objectId 且不碰主视频 input', async () => {
    const conn = makeSendStub()
    const d = makeDriver(conn)
    d.sleep = async () => {}

    await d.setFileToInput(['D:/cover.jpg'], 'cover', 0)
    const idxSet = conn.sent.findIndex((c: any) => c.method === 'DOM.setFileInputFiles')
    const idxEvent = conn.sent.findIndex((c: any) => c.method === 'Runtime.callFunctionOn')
    expect(idxSet).toBeGreaterThan(-1)
    expect(idxEvent).toBeGreaterThan(idxSet)
    expect(conn.sent.filter((c: any) => c.method === 'DOM.setFileInputFiles').length).toBe(1)
    expect(conn.sent.some((c: any) => c.method === 'Runtime.releaseObject' && c.params.objectId === 'obj-cover-1')).toBe(true)
    // 只对封面自己的 input 派发事件，没有针对 .bcc-upload-wrapper 的补派发
    expect(conn.sent.filter((c: any) => c.method === 'Runtime.callFunctionOn').length).toBe(1)
  })
})

describe('Driver.clickCoverConfirm 视口内外分流', () => {
  function setup(coverBtn: any) {
    const mouseEvents: any[] = []
    let domClicks = 0
    const conn: any = {
      isClosed: false,
      on: () => () => {},
      send: async (method: string, params: any) => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1' } } }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 99 }
        if (method === 'Runtime.evaluate') {
          const exp = params.expression || ''
          if (exp.includes('findCoverConfirm(')) return { result: { value: coverBtn } }
          if (exp.includes('clickCoverConfirmDom(')) {
            domClicks++
            return { result: { value: { ok: true, how: 'dom-click' } } }
          }
          return { result: { value: true } }
        }
        if (method === 'Input.dispatchMouseEvent') mouseEvents.push(params)
        return {}
      }
    }
    const d = new Driver(conn, 's1', () => {})
    d.sleep = async () => {}
    return { d, mouseEvents, getDomClicks: () => domClicks }
  }

  it('按钮在视口内：走真实鼠标事件，不走 DOM 兜底', async () => {
    const ctx = setup({ ok: true, enabled: true, c: { x: 1264, y: 800, w: 128, h: 36, visible: true }, inViewport: true })
    const way = await ctx.d.clickCoverConfirm()
    expect(way).toBe('mouse')
    expect(ctx.mouseEvents.length).toBe(3)
    expect(ctx.getDomClicks()).toBe(0)
  })

  it('复现线上事故：按钮中心 y=838 > 视口高 834，不发视口外鼠标坐标而退回 DOM 点击成功', async () => {
    const ctx = setup({ ok: true, enabled: true, c: { x: 1264, y: 838, w: 128, h: 36, visible: true }, inViewport: false })
    const way = await ctx.d.clickCoverConfirm()
    expect(way).toBe('dom')
    expect(ctx.mouseEvents.length).toBe(0)
    expect(ctx.getDomClicks()).toBe(1)
  })

  it('DOM 兜底也失败时如实抛错', async () => {
    const ctx = setup({ ok: false, reason: 'no btn' })
    await expect(ctx.d.clickCoverConfirm()).rejects.toThrow(/未找到封面/)
  })
})

describe('Driver.setCoverSlot 老方案（激活画布 + 真 file chooser）', () => {
  function makeSlotConn(activeSeq: boolean[]) {
    const sent: any[] = [];
    const listeners: Record<string, Function[]> = {};
    let evalCount = 0;
    const conn: any = {
      isClosed: false,
      sent,
      on: (ev: string, cb: Function) => {
        (listeners[ev] = listeners[ev] || []).push(cb);
        return () => { listeners[ev] = (listeners[ev] || []).filter(f => f !== cb); };
      },
      send: async (method: string, params: any) => {
        sent.push({ method, params });
        if (method === 'Runtime.evaluate') {
          const exp = params.expression || '';
          if (exp.includes('coverRatioPanel(')) {
            evalCount++;
            const act = activeSeq[Math.min(evalCount - 1, activeSeq.length - 1)];
            return { result: { value: { ok: true, active: act, title: { x: 600, y: 435, w: 200, h: 20, visible: true }, canvas: { x: 700, y: 560, w: 420, h: 236, visible: true } } } };
          }
          if (exp.includes('findCoverUploadEntry(')) {
            return { result: { value: { ok: true, c: { x: 548, y: 730, w: 160, h: 72, visible: true } } } };
          }
          if (exp.includes('viewport()')) return { result: { value: { w: 1443, h: 874 } } };
          return { result: { value: true } };
        }
        return {};
      },
      emit(ev: string, payload: any, sid?: string) {
        for (const cb of listeners[ev] || []) cb(payload, sid);
      }
    };
    return conn;
  }

  it('未激活时先点标题切 active，再点上传封面入口，通过真 chooser backendNodeId 写文件且关闭拦截', async () => {
    const conn = makeSlotConn([false, false, true]);
    const d = new Driver(conn, 's1', () => {});
    d.sleep = async () => {};
    // 拦截开启后模拟点击「上传封面」入口弹出 chooser
    const origSend = conn.send.bind(conn);
    conn.send = async (method: string, params: any) => {
      const r = await origSend(method, params);
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' && params.y > 700) {
        conn.emit('Page.fileChooserOpened', { backendNodeId: 4321 }, 's1');
      }
      return r;
    };

    const ok = await d.setCoverSlot('D:/169.jpg', '169');
    expect(ok).toBe(true);

    const setFiles = conn.sent.filter((x: any) => x.method === 'DOM.setFileInputFiles');
    expect(setFiles).toHaveLength(1);
    expect(setFiles[0].params).toEqual({ files: ['D:/169.jpg'], backendNodeId: 4321 });

    const clicks = conn.sent.filter((x: any) => x.method === 'Input.dispatchMouseEvent' && x.params.type === 'mousePressed');
    expect(clicks.length).toBeGreaterThanOrEqual(2);
    expect(clicks[0].params.y).toBe(435); // 先点标题 (y=435)
    expect(clicks[clicks.length - 1].params.y).toBe(730); // 后点上传封面入口 (y=730)

    const inter = conn.sent.filter((x: any) => x.method === 'Page.setInterceptFileChooserDialog');
    expect(inter[0].params.enabled).toBe(true);
    expect(inter[inter.length - 1].params.enabled).toBe(false);
  });
});
