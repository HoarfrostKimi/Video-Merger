// 封面探针的真实 DOM 回归测试（不依赖 jsdom，用最小 DOM 桩真跑 PAGE_AGENT_SOURCE）
//
// 2026-12-05 事故：同一个页面连续投第 2 个视频时，第 1 个视频用过的封面弹窗仍留在 DOM 里，
// 旧的 coverRatioPanel 用全局 document.querySelector 取**第一个**匹配 → 读到残留弹窗的 0x0 画布
// （或者 parentElement 为 null 时抛异常，被 Node 侧 waitFor 吞掉），
// 结果「截图里两块画布明明都在」却只报一句「未找到 4:3 / 16:9 两块封面画布」。
//
// 这里用最小 DOM 桩把 PAGE_AGENT_SOURCE 真跑起来，锁死三件事：
//   1) 只认**当前可见**的弹窗，且多个候选取最后一个（最新挂载的）；
//   2) 类名找不到时退到标题文案（首页推荐封面（4:3）/ 个人空间封面（16:9）），再退到顺序；
//   3) 任何情况下都不许抛异常，失败必须带诊断信息。

import { describe, it, expect, vi } from 'vitest'
import { PAGE_AGENT_SOURCE } from '../src/main/biliUploader/pageAgent'
import { Driver } from '../src/main/biliUploader/driver'
import { BiliUploader } from '../src/main/biliUploader/uploader'

// ---------------- 最小 DOM 桩 ----------------
const ZERO = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }

class El {
  tagName: string
  className: string
  id = ''
  attrs: Record<string, string> = {}
  children: El[] = []
  parentElement: El | null = null
  _text: string
  _rect = ZERO
  _style = { display: 'block', visibility: 'visible', opacity: '1', cursor: 'default' }

  constructor(tag: string, cls = '', text = '') {
    this.tagName = tag.toUpperCase()
    this.className = cls
    this._text = text
  }
  get textContent(): string {
    let s = this._text
    for (const c of this.children) s += c.textContent
    return s
  }
  get childNodes() {
    const nodes: Array<{ nodeType: number; nodeValue: string } | El> = []
    if (this._text) nodes.push({ nodeType: 3, nodeValue: this._text })
    for (const c of this.children) nodes.push(c)
    return nodes
  }
  append(child: El): El {
    child.parentElement = this
    this.children.push(child)
    return child
  }
  setRect(r: Partial<typeof ZERO>): El {
    this._rect = { ...ZERO, ...r }
    return this
  }
  getBoundingClientRect() {
    return this._rect
  }
  getAttribute(k: string) {
    return this.attrs[k] ?? null
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = v
    return this
  }
  contains(el: El | null): boolean {
    let n: El | null = el
    while (n) {
      if (n === this) return true
      n = n.parentElement
    }
    return false
  }
  closest(sel: string): El | null {
    let n: El | null = this
    while (n) {
      if (matchSelector(n, sel)) return n
      n = n.parentElement
    }
    return null
  }
  querySelectorAll(sel: string): El[] {
    const res: El[] = []
    const walk = (node: El) => {
      for (const c of node.children) {
        if (matchSelector(c, sel)) res.push(c)
        walk(c)
      }
    }
    walk(this)
    return res
  }
  querySelector(sel: string): El | null {
    return this.querySelectorAll(sel)[0] || null
  }
}

function matchCompound(el: El, compound: string): boolean {
  let s = compound
  const nots: string[] = []
  s = s.replace(/:not\(([^)]*)\)/g, (_, inner: string) => {
    nots.push(inner.trim())
    return ''
  })
  const re = /^([a-zA-Z][\w-]*)?((?:\.[\w-]+)*)((?:#[\w-]+)*)((?:\[[^\]]+\])*)$/
  const mm = s.match(re)
  if (!mm) throw new Error('桩不支持的选择器: ' + compound)
  const [, tag, clsPart, idPart, attrPart] = mm
  if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false
  const cls = (el.className || '').toString()
  const tokens = cls.split(/\s+/).filter(Boolean)
  for (const c of (clsPart || '').split('.').filter(Boolean)) {
    if (!tokens.includes(c)) return false
  }
  for (const id of (idPart || '').split('#').filter(Boolean)) {
    if (el.id !== id) return false
  }
  for (const a of (attrPart || '').match(/\[[^\]]+\]/g) || []) {
    const inner = a.slice(1, -1)
    const am = inner.match(/^([\w-]+)\*?="([^"]*)"$/)
    if (!am) throw new Error('桩不支持的属性选择器: ' + a)
    const [, name, val] = am
    const actual = name === 'class' ? cls : el.attrs[name] ?? ''
    if (!String(actual).includes(val)) return false
  }
  for (const n of nots) if (matchCompound(el, n)) return false
  return true
}

function matchSelector(el: El, selector: string): boolean {
  return selector
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((sel) => {
      const tokens = sel.split(/\s+/)
      if (!matchCompound(el, tokens[tokens.length - 1])) return false
      let node: El | null = el.parentElement
      for (let i = tokens.length - 2; i >= 0; i--) {
        while (node && !matchCompound(node, tokens[i])) node = node.parentElement
        if (!node) return false
        node = node.parentElement
      }
      return true
    })
}

/** 在给定 body 上注入探针，返回 window.__biliAgent */
function run(body: El): any {
  const win: any = {
    getComputedStyle: (el: El) => el._style,
    innerHeight: 1000,
    innerWidth: 1600,
  }
  const doc: any = {
    body,
    querySelectorAll: (s: string) => body.querySelectorAll(s),
    querySelector: (s: string) => body.querySelector(s),
    createTreeWalker: () => ({ nextNode: () => null }),
  }
  new Function('window', 'document', 'NodeFilter', 'Node', PAGE_AGENT_SOURCE)(win, doc, {}, {})
  return win.__biliAgent
}

/** 造一个封面弹窗；hidden=true 表示整块 display:none + 尺寸 0（残留弹窗） */
function coverDialog(opts: { hidden: boolean; withClassNames: boolean }) {
  const dlg = new El('div', 'bcc-dialog__wrapper')
  const inner = dlg.append(new El('div', 'bcc-dialog'))
  inner.append(new El('div', 'cover-editor-head'))._text = '封面制作'
  const panel = inner.append(new El('div', 'cover-editor-panel'))

  const mk = (ratio: '43' | '169', titleText: string) => {
    const p = panel.append(new El('div', 'cover-editor-panel-item'))
    p.append(new El('div', 'cover-editor-panel-canvas-title'))._text = titleText
    const cls = opts.withClassNames
      ? 'cover-editor-panel-canvas-image ' + (ratio === '169' ? 'editor_16_9' : 'editor_4_3')
      : 'cover-editor-panel-canvas-box'
    const box = p.append(new El('div', cls))
    box._text = '拖拽图片或点击上传'
    return box
  }
  const b43 = mk('43', '首页推荐封面（4:3）')
  const b169 = mk('169', '个人空间封面（16:9）')

  const upload = inner.append(new El('div', 'cover-upload'))
  const area = upload.append(new El('div', 'upload-area'))
  area._text = '上传封面'

  if (opts.hidden) {
    dlg._style = { display: 'none', visibility: 'hidden', opacity: '1', cursor: 'default' }
  } else {
    const r = { left: 300, top: 100, width: 900, height: 700 }
    dlg.setRect(r)
    inner.setRect(r)
    panel.setRect(r)
    b43.setRect({ left: 400, top: 200, width: 400, height: 300 })
    b169.setRect({ left: 400, top: 560, width: 400, height: 225 })
    area.setRect({ left: 500, top: 800, width: 200, height: 60 })
    for (const p of panel.children) p.setRect({ left: 400, top: 180, width: 420, height: 320 })
  }
  return { dlg, b43, b169, area }
}

describe('封面探针：残留弹窗 + 新弹窗（2026-12-05 第 2 个视频事故）', () => {
  it('只认当前可见的弹窗，画布坐标来自新弹窗而不是残留的 0x0', () => {
    const body = new El('body', '')
    body.append(coverDialog({ hidden: true, withClassNames: true }).dlg) // 第 1 个视频的残留
    body.append(coverDialog({ hidden: false, withClassNames: true }).dlg) // 第 2 个视频的新弹窗
    const api = run(body)

    const a = api.coverRatioPanel('43')
    const b = api.coverRatioPanel('169')
    expect(a.ok).toBe(true)
    expect(b.ok).toBe(true)
    expect(a.how).toBe('class')
    // 关键：不能是残留弹窗的 0x0
    expect(a.canvas.w).toBeGreaterThan(0)
    expect(a.canvas.h).toBeGreaterThan(0)
    expect(b.canvas.w).toBeGreaterThan(0)
    expect(b.canvas.h).toBeGreaterThan(0)
    // 4:3 与 16:9 必须是两块不同的画布
    expect(a.canvas.y).not.toBe(b.canvas.y)
  })

  it('「上传封面」入口也取新弹窗里的那个', () => {
    const body = new El('body', '')
    body.append(coverDialog({ hidden: true, withClassNames: true }).dlg)
    body.append(coverDialog({ hidden: false, withClassNames: true }).dlg)
    const api = run(body)
    const up = api.findCoverUploadEntry()
    expect(up.ok).toBe(true)
    expect(up.c.w).toBeGreaterThan(0)
  })

  it('类名变了（没有 editor_4_3 / editor_16_9）时靠标题文案兜底', () => {
    const body = new El('body', '')
    body.append(coverDialog({ hidden: true, withClassNames: true }).dlg)
    body.append(coverDialog({ hidden: false, withClassNames: false }).dlg)
    const api = run(body)

    const a = api.coverRatioPanel('43')
    const b = api.coverRatioPanel('169')
    expect(a.ok).toBe(true)
    expect(b.ok).toBe(true)
    expect(a.how).toBe('text')
    expect(a.canvas.w).toBeGreaterThan(0)
    expect(b.canvas.w).toBeGreaterThan(0)
    // 兜底不能把「标题」当成画布
    expect(a.canvas.y).not.toBe(b.canvas.y)
  })

  it('active / inactive 判定要跟着面板容器走（fillCoverSlot 靠它决定点不点画布）', () => {
    const body = new El('body', '')
    const d = coverDialog({ hidden: false, withClassNames: true })
    d.b43.parentElement!.className = 'cover-editor-panel-item active'
    d.b169.parentElement!.className = 'cover-editor-panel-item inactive'
    body.append(d.dlg)
    const api = run(body)

    expect(api.coverRatioPanel('43').active).toBe(true)
    expect(api.coverRatioPanel('169').active).toBe(false)
  })

  it('两个弹窗都「可见」（残留没被隐藏）时，必须认快照之外的新弹窗', () => {
    // 2026-12-05 第 2 个视频的真实情况：第 1 个视频的封面弹窗并没有被隐藏，
    // 只是叠在下面 —— 光看可见性分不出新旧，必须靠「打开前快照」区分身份。
    const body = new El('body', '')
    const stale = coverDialog({ hidden: false, withClassNames: true })
    body.append(stale.dlg)
    const api = run(body)
    api.snapshotCoverHeads() // 打开新弹窗之前拍快照

    const fresh = coverDialog({ hidden: false, withClassNames: true })
    // 让新旧两个弹窗的画布坐标不同，才能验证取到的是哪一个
    stale.b43.setRect({ left: 10, top: 10, width: 300, height: 225 })
    fresh.b43.setRect({ left: 400, top: 200, width: 400, height: 300 })
    body.append(fresh.dlg)

    const a = api.coverRatioPanel('43')
    expect(a.ok).toBe(true)
    expect(a.canvas.y).toBe(350) // 新弹窗 4:3 画布的中心 y
    const st = api.coverDialogState()
    expect(st.heads).toBe(2)
    expect(st.snapshot).toBe(1)
  })

  it('真的没有画布时不许抛异常，必须回 ok:false + 诊断', () => {
    const body = new El('body', '')
    body.append(coverDialog({ hidden: true, withClassNames: true }).dlg) // 只有残留弹窗
    const api = run(body)

    let r: any
    expect(() => { r = api.coverRatioPanel('43') }).not.toThrow()
    expect(r.ok).toBe(false)
    expect(r.reason).toBeTruthy()
    expect(r.diag).toBeTruthy()
    expect(typeof r.diag.dialogHeads).toBe('number')
  })
})

describe('封面探针：按比例直接写各自的 image input（对齐插件 steps/cover.js）', () => {
  /** 在画布里塞一个隐藏的 image file input */
  function addInput(parent: El, cls = ''): El {
    const inp = parent.append(new El('input', cls))
    inp.attrs['type'] = 'file'
    inp.attrs['accept'] = 'image/jpeg,image/png'
    return inp
  }

  it('能按类名（editor_4_3 / editor_16_9）认出每个 input 属于哪个比例', () => {
    const body = new El('body', '')
    const d = coverDialog({ hidden: false, withClassNames: true })
    addInput(d.b43) // 画布 class 带 editor_4_3
    addInput(d.b169) // 画布 class 带 editor_16_9
    body.append(d.dlg)
    const api = run(body)

    const r = api.coverInputsByRatio()
    expect(r.ok).toBe(true)
    expect(r.count).toBe(2)
    expect(r.inputs.map((x: any) => x.ratio)).toEqual(['43', '169'])
    // 下标必须和 findCoverInputs 登记的一致（driver 靠下标写文件）
    expect(api.findCoverInputs().count).toBe(2)
  })

  it('类名认不出时靠面板文案（4:3 / 16:9）认比例', () => {
    const body = new El('body', '')
    const d = coverDialog({ hidden: false, withClassNames: false })
    addInput(d.b43)
    addInput(d.b169)
    body.append(d.dlg)
    const api = run(body)

    const r = api.coverInputsByRatio()
    expect(r.ok).toBe(true)
    expect(r.inputs.map((x: any) => x.ratio)).toEqual(['43', '169'])
  })

  it('左侧「贴纸 / 滤镜」工具栏里的 image input 必须排除（写进去会变成加贴纸）', () => {
    const body = new El('body', '')
    const d = coverDialog({ hidden: false, withClassNames: true })
    addInput(d.b43)
    addInput(d.b169)
    const rail = d.dlg.append(new El('div', 'tool-sidebar'))
    rail._text = '贴纸'
    addInput(rail)
    body.append(d.dlg)
    const api = run(body)

    const r = api.coverInputsByRatio()
    expect(r.count).toBe(2)
    expect(r.inputs.every((x: any) => x.ratio === '43' || x.ratio === '169')).toBe(true)
  })

  it('一个 image input 都没有时回 ok:false 且不抛异常', () => {
    const body = new El('body', '')
    body.append(coverDialog({ hidden: false, withClassNames: true }).dlg)
    const api = run(body)

    let r: any
    expect(() => { r = api.coverInputsByRatio() }).not.toThrow()
    expect(r.ok).toBe(false)
    expect(r.count).toBe(0)
  })

  it('coverPanelFilled 不许抛异常（找不到画布时回 ok:false）', () => {
    const body = new El('body', '')
    body.append(coverDialog({ hidden: true, withClassNames: true }).dlg)
    const api = run(body)

    let r: any
    expect(() => { r = api.coverPanelFilled('169') }).not.toThrow()
    expect(r.ok).toBe(false)
    expect(r.filled).toBe(false)
  })

  it('探针源码里不能出现反引号（注入模板约束）', () => {
    expect(PAGE_AGENT_SOURCE).not.toContain('`')
  })

  function makeSlotUploader(slotOk: boolean, filledAfterCalls = 1) {
    let slotCalls = 0
    let probeCalls = 0
    const writes: string[] = []
    const d: any = {
      conn: { isClosed: false },
      sleep: async () => {},
      setFileToInput: async (files: string[]) => { writes.push(files[0]) },
      setCoverSlot: async (_file: string, _ratio: string) => {
        slotCalls++
        return slotOk
      },
      waitFor: async (fn: any, opts: any) => {
        for (let i = 0; i < 5; i++) {
          const r = await fn()
          if (r) return r
        }
        return null
      },
      call: async (method: string) => {
        if (method === 'coverPanelFilled') {
          probeCalls++
          return { ok: true, filled: probeCalls >= filledAfterCalls }
        }
        return { ok: true }
      }
    }
    const u: any = new BiliUploader(d, { visibility: '仅自己可见' }, () => {})
    return { u, writes, getSlotCalls: () => slotCalls }
  }

  it('fillCoverSlot 老路线：setCoverSlot 真 chooser 上传后，必须 coverPanelFilled 确认画布真出图才算成功，绝不写 input #0', async () => {
    const { u, writes, getSlotCalls } = makeSlotUploader(true, 2)
    const ok = await u.fillCoverSlot('169', 'D:/c169.jpg')
    expect(ok).toBe(true)
    expect(getSlotCalls()).toBe(1)
    expect(writes).toEqual([])
  })

  it('fillCoverSlot：连续 3 次画布未出图时返回 false，不退化成盲写 input #0', async () => {
    const { u, writes, getSlotCalls } = makeSlotUploader(false, 999)
    const ok = await u.fillCoverSlot('169', 'D:/c169.jpg')
    expect(ok).toBe(false)
    expect(getSlotCalls()).toBe(3)
    expect(writes).toEqual([])
  })

  it('coverPanelFilled 防串画布误判：4:3 有 fabric canvas 而 16:9 是 empty 占位盒时，16:9 必须判 false', () => {
    const wrap = new El('div', 'bcc-dialog__wrapper')
    const dlg = wrap.append(new El('div', 'bcc-dialog'))
    dlg.append(new El('div', 'cover-editor-head'))._text = '封面制作'
    const panel = dlg.append(new El('div', 'cover-editor-panel'))
    const canvasWrap = panel.append(new El('div', 'cover-editor-panel-canvas'))

    const p43 = canvasWrap.append(new El('div', 'active')).setRect({ left: 100, top: 50, width: 420, height: 272 })
    p43.append(new El('div', 'cover-editor-panel-canvas-title'))._text = '首页推荐封面（4:3）'
    const box43 = p43.append(new El('div', 'cover-editor-panel-canvas-image editor_4_3')).setRect({ left: 100, top: 110, width: 420, height: 236 })
    const cv = box43.append(new El('canvas', 'lower-canvas')).setRect({ left: 100, top: 110, width: 420, height: 236 })
    ;(cv as any).width = 525
    ;(cv as any).height = 295

    const p169 = canvasWrap.append(new El('div', 'inactive')).setRect({ left: 100, top: 340, width: 420, height: 272 })
    p169.append(new El('div', 'cover-editor-panel-canvas-title'))._text = '个人空间封面（16:9）'
    p169.append(new El('div', 'cover-editor-panel-canvas-empty ratio_16_9')).setRect({ left: 100, top: 400, width: 420, height: 236 })

    const body = new El('body', '')
    body.append(wrap)
    const api = run(body)

    expect(api.coverRatioPanel('43').active).toBe(true)
    expect(api.coverRatioPanel('169').active).toBe(false)
    expect(api.coverPanelFilled('43').filled).toBe(true)
    expect(api.coverPanelFilled('169').filled).toBe(false)
  })
})

describe('封面探针：源码层面的硬约束', () => {
  it('不许再用全局 querySelector 取封面画布（会读到残留弹窗）', () => {
    expect(PAGE_AGENT_SOURCE).not.toMatch(/document\.querySelector\('\.cover-editor-panel-canvas-image/)
    expect(PAGE_AGENT_SOURCE).toContain('visibleCoverRoot')
    expect(PAGE_AGENT_SOURCE).toContain('findCoverPanel')
  })

  it('coverRatioPanel 必须包在 try/catch 里（抛异常会被 waitFor 吞成一句超时）', () => {
    const start = PAGE_AGENT_SOURCE.indexOf('function coverPanelState(ratio)')
    const body = PAGE_AGENT_SOURCE.slice(start, start + 2500)
    expect(body).toContain('try {')
    expect(body).toContain('catch')
  })

  it('封面身份靠「打开前快照」区分，不靠可见性猜', () => {
    expect(PAGE_AGENT_SOURCE).toContain('snapshotCoverHeads()')
    expect(PAGE_AGENT_SOURCE).toContain('function currentCoverRoot()')
    // 所有封面探针都必须走 currentCoverRoot，不能再出现裸的 visibleCoverRoot 调用
    const calls = PAGE_AGENT_SOURCE.match(/visibleCoverRoot\(\)/g) || []
    // 只允许：函数定义本身 + currentCoverRoot 里的兜底 + coverDiag 的诊断
    expect(calls.length).toBeLessThanOrEqual(4)
  })

  it('真实鼠标点击有视口保护（运行验证）：视口外坐标不发鼠标事件，视口内正常发送', async () => {
    const mouseEvents: any[] = []
    const conn: any = {
      isClosed: false,
      on: () => () => {},
      send: async (method: string, params: any) => {
        if (method === 'Runtime.evaluate' && (params.expression || '').includes('viewport')) {
          return { result: { value: { w: 1442, h: 834 } } }
        }
        if (method === 'Input.dispatchMouseEvent') mouseEvents.push(params)
        return {}
      }
    }
    const d = new Driver(conn, 's1', () => {})
    d.sleep = async () => {}

    await expect(d.clickRect({ x: 1264, y: 838, w: 128, h: 36, visible: true })).rejects.toThrow('点击坐标在视口外')
    expect(mouseEvents.length).toBe(0)

    await d.clickRect({ x: 1264, y: 800, w: 128, h: 30, visible: true })
    expect(mouseEvents.length).toBe(3)
  })
})
