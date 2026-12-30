import { describe, it, expect, vi, afterEach } from 'vitest'
import { PAGE_AGENT_SOURCE } from '../src/main/biliUploader/pageAgent'
import { ANTI_THROTTLE_FLAGS } from '../src/main/biliUploader/browser'
import { BiliUploader } from '../src/main/biliUploader/uploader'

// ===================== 轻量 DOM 树 mock（支持 TreeWalker / closest / querySelector(All)） =====================

function matchAttr(el: any, attr: string): boolean {
  const m = attr.match(/^([\w-]+)(?:([*]?=)"([^"]*)")?$/)
  if (!m) return false
  const val = m[1] === 'class' ? String(el.className || '') : m[1] === 'type' ? (el.attrs.type || '') : (el.attrs[m[1]] ?? '')
  if (m[2] === '*=') return String(val).includes(m[3])
  if (m[2] === '=') return String(val) === m[3]
  return el.attrs[m[1]] !== undefined || (m[1] === 'type' && !!el.attrs.type)
}

function matchesOne(el: any, singleSel: string): boolean {
  const sel = singleSel.trim()
  if (!el || !sel) return false
  // 处理后代选择器（如 '[class*="title"] input'）
  const parts = sel.split(/\s+(?![^\[]*\])/).filter(Boolean)
  if (parts.length > 1) {
    const last = parts.pop()!
    if (!matchesOne(el, last)) return false
    let cur = el.parentElement
    for (let i = parts.length - 1; i >= 0; i--) {
      while (cur && !matchesOne(cur, parts[i])) cur = cur.parentElement
      if (!cur) return false
      cur = cur.parentElement
    }
    return true
  }
  if (sel.startsWith('#')) return el.id === sel.slice(1)
  if (sel.startsWith('.')) return String(el.className || '').split(/\s+/).includes(sel.slice(1))
  const re = /^([a-zA-Z][\w-]*)?((?:\.[\w-]+|\[[^\]]+\])*)$/
  const m = sel.match(re)
  if (!m) return false
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false
  const rest = m[2] || ''
  const tokens = rest.match(/\.[\w-]+|\[[^\]]+\]/g) || []
  for (const t of tokens) {
    if (t.startsWith('.')) {
      if (!String(el.className || '').split(/\s+/).includes(t.slice(1))) return false
    } else {
      if (!matchAttr(el, t.slice(1, -1))) return false
    }
  }
  return true
}

function matchesSelector(el: any, selector: string): boolean {
  if (!selector || selector === '*') return true
  return selector.split(',').some((s) => matchesOne(el, s))
}

function makeEl(tag: string, opts: any = {}) {
  const node: any = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    className: opts.className || '',
    id: opts.id || '',
    attrs: opts.attrs || {},
    parentElement: null,
    childNodes: [],
    children: [],
    textContent: opts.text || '',
    _value: opts.value || '',
    events: [] as string[],
    clicked: 0,
    scrolled: 0,
    rect: opts.rect || { left: 10, top: 10, width: 200, height: 30, bottom: 40, right: 210 },
    get value() { return this._value },
    set value(v: any) { this._value = String(v) },
    getAttribute(k: string) { return k === 'type' && this.attrs.type ? this.attrs.type : (this.attrs[k] ?? null) },
    closest(sel: string) {
      let cur: any = this
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, sel)) return cur
        cur = cur.parentElement
      }
      return null
    },
    querySelector(sel: string) { return queryAll(this, sel)[0] || null },
    querySelectorAll(sel: string) { return queryAll(this, sel) },
    scrollIntoView() { this.scrolled++ },
    contains(target: any) {
      let c = target
      while (c) { if (c === this) return true; c = c.parentElement }
      return false
    },
    getBoundingClientRect() {
      const r = this.rect
      return { ...r, bottom: r.bottom ?? (r.top + r.height), right: r.right ?? (r.left + r.width) }
    },
    dispatchEvent(e: any) { this.events.push(e.type); this.lastEvent = e; return true },
    click() { this.clicked++ },
    appendChild(child: any) { child.parentElement = this; this.childNodes.push(child); this.children.push(child); return child },
  }
  if (opts.text) {
    const tn: any = { nodeType: 3, nodeValue: opts.text, parentElement: node }
    node.childNodes.push(tn)
  }
  for (const child of opts.children || []) node.appendChild(child)
  return node
}


function queryAll(root: any, selector: string): any[] {
  const out: any[] = []
  const walk = (n: any) => {
    for (const c of n.childNodes || []) {
      if (c.nodeType === 1) {
        if (matchesSelector(c, selector)) out.push(c)
        walk(c)
      }
    }
  }
  walk(root)
  return out
}

// 为 makeEl 节点补上 appendChild
function installDom(body: any, opts: { href?: string; host?: string; innerHeight?: number; docOverrides?: any } = {}) {
  const doc: any = {
    body,
    childNodes: [body],
    documentElement: { scrollHeight: 2000 },
    hidden: false,
    visibilityState: 'visible',
    hasFocus: () => true,
    querySelector: (s: string) => queryAll(body, s)[0] || (matchesSelector(body, s) ? body : null),
    querySelectorAll: (s: string) => queryAll(body, s),
    createTreeWalker: (root: any) => {
      const texts: any[] = []
      const walk = (n: any) => {
        for (const c of n.childNodes || []) {
          if (c.nodeType === 3) texts.push(c)
          else walk(c)
        }
      }
      walk(root)
      let i = 0
      return { nextNode: () => texts[i++] || null }
    },
    ...(opts.docOverrides || {}),
  }
  const scrolledTo: any[] = []
  const win: any = {
    innerHeight: opts.innerHeight || 900,
    getComputedStyle: () => ({ cursor: 'auto', display: 'block', visibility: 'visible' }),
    scrollTo: (...a: any[]) => { scrolledTo.push(a) },
  }
  ;(globalThis as any).window = win
  ;(globalThis as any).document = doc
  ;(globalThis as any).location = { host: opts.host || 'member.bilibili.com', href: opts.href || 'https://member.bilibili.com/platform/upload/video/frame' }
  ;(globalThis as any).NodeFilter = { SHOW_TEXT: 4 }
  new Function('return (' + PAGE_AGENT_SOURCE + ')')()
  return { agent: win.__biliAgent, doc, win, scrolledTo }
}

const prevGlobals = {
  window: (globalThis as any).window,
  document: (globalThis as any).document,
  location: (globalThis as any).location,
  NodeFilter: (globalThis as any).NodeFilter,
  HTMLInputElement: (globalThis as any).HTMLInputElement,
  HTMLTextAreaElement: (globalThis as any).HTMLTextAreaElement,
}

afterEach(() => {
  ;(globalThis as any).window = prevGlobals.window
  ;(globalThis as any).document = prevGlobals.document
  ;(globalThis as any).location = prevGlobals.location
  ;(globalThis as any).NodeFilter = prevGlobals.NodeFilter
  ;(globalThis as any).HTMLInputElement = prevGlobals.HTMLInputElement
  ;(globalThis as any).HTMLTextAreaElement = prevGlobals.HTMLTextAreaElement
})

describe('pageAgent 运行契约（真实执行探针代码）', () => {
  it('语法合法、IIFE 注册 __biliAgent 且全部核心方法存在', () => {
    expect(() => new Function(PAGE_AGENT_SOURCE)).not.toThrow()
    const body = makeEl('body')
    const { agent } = installDom(body)
    const required = [
      'probe', 'findVideoInput', 'findCoverInputs', 'findTitleInput', 'readTitle', 'setTitle',
      'findDeclarationLabel', 'readDeclaration', 'declarationOpeners', 'findDeclarationOption',
      'findVisibility', 'findCoverEntry', 'coverDialogState', 'coverUploaded', 'findCoverConfirm',
      'findCoverNotModified', 'coverRatioPanel', 'findCoverUploadEntry', 'coverSyncState',
      'findCoverClose', 'findSubmitButton', 'submitProgressShown', 'findMessageBox',
      'uploadStatus', 'clickSubmitButton', 'countTaskCards',
      'scrollIntoView', 'readFormErrors', 'snapshot', 'allCardsUploaded', 'findTaskCard',
    ]
    for (const m of required) expect(typeof (agent as any)[m], m).toBe('function')
  })

  it('不含任何 setTimeout / Promise / await（等待必须由 Node 侧负责，防页面节流）', () => {
    expect(PAGE_AGENT_SOURCE).not.toMatch(/setTimeout|setInterval/)
    expect(PAGE_AGENT_SOURCE).not.toMatch(/\bawait\b/)
    expect(PAGE_AGENT_SOURCE).not.toMatch(/new Promise/)
  })

  it('probe 的登录判定只看域名与密码框，正文出现「扫码登录」字样不误判', () => {
    const body = makeEl('body', { children: [makeEl('div', { text: '扫码登录后享更多权益' })] })
    const { agent } = installDom(body)
    expect(agent.probe().isLoginPage).toBe(false)

    const pwd = makeEl('input', { attrs: { type: 'password' } })
    const body2 = makeEl('body')
    body2.appendChild ? body2.appendChild(pwd) : body2.appendChild(pwd)
    const ctx2 = installDom(body2)
    expect(ctx2.agent.probe().isLoginPage).toBe(true)

    const ctx3 = installDom(makeEl('body'), { host: 'passport.bilibili.com' })
    expect(ctx3.agent.probe().isLoginPage).toBe(true)
  })

  it('findVideoInput 严格模式拒绝 name=buploader 备用 input，仅包裹在主上传区时命中', () => {
    const spare = makeEl('input', { attrs: { type: 'file', name: 'buploader', accept: 'video/mp4' } })
    const b1 = makeEl('body')
    b1.appendChild(spare)
    const c1 = installDom(b1)
    expect(c1.agent.findVideoInput().ok).toBe(false)
    expect(c1.agent.findVideoInput(false).primary).toBe(false)

    const primary = makeEl('input', { attrs: { type: 'file', accept: 'video/mp4' } })
    const wrap = makeEl('div', { className: 'bcc-upload-wrapper' })
    wrap.appendChild(primary)
    const b2 = makeEl('body')
    b2.appendChild(wrap)
    const c2 = installDom(b2)
    const r = c2.agent.findVideoInput()
    expect(r.ok).toBe(true)
    expect(r.primary).toBe(true)
  })

  it('setTitle 使用原生 setter 并派发 input/change，readTitle 能读回', () => {
    ;(globalThis as any).HTMLInputElement = function () {}
    Object.defineProperty((globalThis as any).HTMLInputElement.prototype, 'value', {
      set(v: string) { this._value = v },
      get() { return this._value },
      configurable: true
    })
    const input = makeEl('input', { attrs: { placeholder: '请输入标题' } })
    // 修正 placeholder 匹配「输入标题」
    input.attrs.placeholder = '输入标题'
    const b = makeEl('body')
    b.appendChild(input)
    const { agent } = installDom(b)
    const r = agent.setTitle('2026-12-29 新标题')
    expect(r.ok).toBe(true)
    expect(r.value).toBe('2026-12-29 新标题')
    expect(input.events).toEqual(['input', 'change'])
    expect(agent.readTitle().value).toBe('2026-12-29 新标题')
  })

  it('findVisibility 精确 token 判定选中态（inactive/unchecked 不误判），折叠区报 hidden', () => {
    const box = makeEl('div', { className: 'check-radio-v2-box unchecked' })
    const container = makeEl('div', { className: 'check-radio-v2-container inactive', children: [] })
    const name = makeEl('span', { className: 'check-radio-v2-name', text: '仅自己可见' })
    container.appendChild(box)
    container.appendChild(name)

    name.parentElement = container
    const b = makeEl('body')
    b.appendChild(container)

    let ctx = installDom(b)
    expect(ctx.agent.findVisibility('仅自己可见')).toMatchObject({ ok: true, active: false })

    container.className = 'check-radio-v2-container active'
    ctx = installDom(b)
    expect(ctx.agent.findVisibility('仅自己可见').active).toBe(true)

    container.className = 'check-radio-v2-container inactive'
    container.rect = { left: 0, top: 0, width: 0, height: 0 }
    ctx = installDom(b)
    expect(ctx.agent.findVisibility('仅自己可见')).toMatchObject({ ok: false, hidden: true })
  })

  it('findSubmitButton 跳过隐藏/禁用候选选可见可用按钮；全隐藏时返回 invisible', () => {
    const hiddenBtn = makeEl('div', { className: 'btn disabled', text: '立即投稿', rect: { left: 0, top: 0, width: 0, height: 0 } })
    const goodBtn = makeEl('button', { className: 'btn primary', text: '立即投稿', rect: { left: 20, top: 20, width: 120, height: 40 } })
    const b = makeEl('body')
    b.appendChild(hiddenBtn)
    b.appendChild(goodBtn)
    const ctx = installDom(b)
    const r = ctx.agent.findSubmitButton()
    expect(r.ok).toBe(true)
    expect(r.enabled).toBe(true)
    expect(r.candidates).toBe(2)
    expect(goodBtn.scrolled).toBeGreaterThan(0)

    const hiddenOnly = makeEl('div', { className: 'btn', text: '立即投稿', rect: { left: 0, top: 0, width: 0, height: 0 } })
    const b2 = makeEl('body')
    b2.appendChild(hiddenOnly)
    const ctx2 = installDom(b2)
    expect(ctx2.agent.findSubmitButton()).toMatchObject({ ok: false, reason: 'invisible', candidates: 1 })
  })

  it('findSubmitButton 对落在视口外的按钮触发 window.scrollTo', () => {
    const lowBtn = makeEl('button', { className: 'btn', text: '立即投稿', rect: { left: 20, top: 1700, width: 120, height: 40 } })
    const b = makeEl('body')
    b.appendChild(lowBtn)
    const ctx = installDom(b, { innerHeight: 900 })
    const r = ctx.agent.findSubmitButton()
    expect(r.inViewport).toBe(false)
    expect(ctx.scrolledTo.length).toBeGreaterThan(0)
  })

  it('卡片探针只读数量与位置，绝不点击或删除卡片', () => {
    const c0 = makeEl('div', { className: 'task', text: '10.mp4', attrs: { title: '10.mp4' } })
    const c1 = makeEl('div', { className: 'task', text: '1.mp4', attrs: { title: '1.mp4' } })
    const b = makeEl('body')
    b.appendChild(c0)
    b.appendChild(c1)
    const { agent } = installDom(b)
    expect(agent.countTaskCards().count).toBe(2)
    expect(agent.findTaskCard('1', 1).index).toBe(1)
    expect(c0.clicked).toBe(0)
    expect(c1.clicked).toBe(0)
    expect(b.childNodes.length).toBe(2)
  })

  it('封面 image input 定位跳过贴纸/工具栏 input，只收封面输入框', () => {
    const stickerInp = makeEl('input', { attrs: { type: 'file', accept: 'image/png' } })
    const stickerWrap = makeEl('div', { className: 'tool-sticker', text: '贴纸' })
    stickerWrap.appendChild(stickerInp)

    const coverInp = makeEl('input', { attrs: { type: 'file', accept: 'image/png,image/jpeg' } })
    const coverWrap = makeEl('div', { className: 'cover-upload' })
    coverWrap.appendChild(coverInp)

    const b = makeEl('body')
    b.appendChild(stickerWrap)
    b.appendChild(coverWrap)
    const { agent } = installDom(b)
    const r = agent.findCoverInputs()
    expect(r).toEqual({ ok: true, count: 1 })
  })
})


describe('封面「完成」按钮探针（被窗口下沿截断场景）', () => {
  function buildDialog() {
    const dlg = makeEl('div', { className: 'bcc-dialog cover-dialog' })
    const footer = makeEl('div', { className: 'bcc-dialog__footer' })
    const btn = makeEl('button', {
      className: 'btn btn-primary',
      text: '完成',
      rect: { left: 1200, top: 820, width: 128, height: 36 }
    })
    footer.appendChild(btn)
    dlg.appendChild(footer)
    return { dlg, btn }
  }

  it('findCoverConfirm 滚动后按钮仍超出视口时 inViewport=false；clickCoverConfirmDom 对该按钮只点一次', () => {
    const { dlg, btn } = buildDialog()
    const body = makeEl('body')
    body.appendChild(dlg)
    // jsdom 式 offsetParent 不需要；getComputedStyle 已在 installDom 里给 display/visibility
    const ctx = installDom(body, { innerHeight: 834 })
    const r = ctx.agent.findCoverConfirm()
    expect(r.ok).toBe(true)
    expect(r.enabled).toBe(true)
    expect(r.inViewport).toBe(false)
    expect(r.c.y).toBe(838)

    const domR = ctx.agent.clickCoverConfirmDom()
    expect(domR.ok).toBe(true)
    expect(btn.clicked).toBe(1)
  })

  it('按钮禁用时 clickCoverConfirmDom 拒绝点击', () => {
    const { dlg, btn } = buildDialog()
    btn.disabled = true
    const body = makeEl('body')
    body.appendChild(dlg)
    const ctx = installDom(body, { innerHeight: 834 })
    const r = ctx.agent.clickCoverConfirmDom()
    expect(r.ok).toBe(false)
    expect(btn.clicked).toBe(0)
  })
})

// ===================== 上传器与驱动真实实例行为 =====================

function makeUploader(
  overrides: Record<string, any> = {},
  driverOverrides: Record<string, any> = {},
  opts: any = {},
  newPage?: () => Promise<any>
) {
  const calls: Array<{ method: string; args: any[] }> = []
  const fakeDriver: any = {
    conn: { isClosed: false },
    screenshot: async () => null,
    sleep: async () => {},
    ensureAgent: async () => {},
    clickRect: async () => {},
    setFileToInput: async () => {},
    setFileViaAddVideo: async () => {},
    call: async (method: string, ...args: any[]) => {
      calls.push({ method, args })
      return { ok: true }
    },
    waitFor: async (fn: any) => fn(),
    waitForOrThrow: async (fn: any) => fn(),
    ...driverOverrides,
  }
  const u: any = new BiliUploader(fakeDriver, { visibility: '仅自己可见', strictVerify: true, ...opts }, () => {}, newPage)
  Object.assign(u, overrides)
  return { u, calls, fakeDriver }
}

describe('BiliUploader 实例行为契约（真实方法执行）', () => {
  it('verifyBeforeSubmit：expectedCards 传入时先查卡片数再读标题；省略时不查卡片数', async () => {
    const methods: string[] = []
    const { u } = makeUploader({}, {
      call: async (method: string) => {
        methods.push(method)
        if (method === 'countTaskCards') return { count: 2, texts: ['a', 'b'] }
        if (method === 'readTitle') return { ok: true, value: '标题A' }
        if (method === 'readDeclaration') return { ok: true, value: '内容无需标注' }
        if (method === 'findVisibility') return { ok: true, active: true }
        return { ok: false, errors: [] }
      }
    })
    await expect(u.verifyBeforeSubmit('标题A', 1)).rejects.toThrow(/期望 1 个/)
    expect(methods[0]).toBe('countTaskCards')
    expect(methods).toContain('readTitle')

    const methods2: string[] = []
    const { u: u2 } = makeUploader({}, {
      call: async (method: string) => {
        methods2.push(method)
        if (method === 'readTitle') return { ok: true, value: '标题A' }
        if (method === 'readDeclaration') return { ok: true, value: '内容无需标注' }
        if (method === 'findVisibility') return { ok: true, active: true }
        return { ok: false, errors: [] }
      }
    })
    await u2.verifyBeforeSubmit('标题A')
    expect(methods2).not.toContain('countTaskCards')
  })

  it('verifyBeforeSubmit：可见范围未选中 / 标题不符时阻止投稿', async () => {
    const { u } = makeUploader({}, {
      call: async (method: string) => {
        if (method === 'countTaskCards') return { count: 1, texts: ['a'] }
        if (method === 'readTitle') return { ok: true, value: '别的标题' }
        if (method === 'readDeclaration') return { ok: true, value: '无需标注' }
        if (method === 'findVisibility') return { ok: true, active: false }
        return { ok: false, errors: [] }
      }
    })
    await expect(u.verifyBeforeSubmit('期望标题', 1)).rejects.toThrow(/未处于选中状态/)
  })

  it('submitStrict 填完表立刻点投稿（不等上传完成、不等落地）；拿不到提交正信号绝不盲点第二次', async () => {
    let clickCount = 0
    const order: string[] = []
    const { u } = makeUploader({
      waitRiskCaptchaCleared: async () => {},
      waitUploadComplete: async () => { order.push('waitUpload') },
      clickSubmit: async () => { clickCount++; order.push('click') },
      confirmSubmitted: async () => null,
      waitSubmissionLanded: async () => { order.push('landed') },
    }, {
      waitFor: async (fn: any) => (await fn()) || null,
      call: async (method: string) => {
        if (method === 'findSubmitButton') return { ok: true, enabled: true, c: { x: 1, y: 1 } }
        if (method === 'findMessageBox') return { ok: false }
        return { ok: false }
      }
    })
    await expect(u.submitStrict()).rejects.toThrow(/未拿到明确提交信号/)
    expect(clickCount).toBe(1)
    // 按钮可点就不等上传完成，直接点投稿
    expect(order).toEqual(['click'])

    // 拿到 waitAuto / submitting 正信号即算受理：不等上传完成、不等落地，立刻返回（保持标签页打开）
    for (const how of ['waitAuto', 'submitting']) {
      order.length = 0
      const { u: uOk } = makeUploader({
        waitRiskCaptchaCleared: async () => {},
        waitUploadComplete: async () => { order.push('waitUpload') },
        clickSubmit: async () => { order.push('click') },
        confirmSubmitted: async () => ({ how }),
        waitSubmissionLanded: async () => { order.push('landed') },
      }, {
        waitFor: async (fn: any) => (await fn()) || null,
        call: async (method: string) => method === 'findSubmitButton' ? { ok: true, enabled: true } : { ok: false },
        sleep: async () => {},
      })
      await expect(uOk.submitStrict()).resolves.toBeUndefined()
      expect(order).toEqual(['click'])
    }

    const { u: uBox } = makeUploader({
      waitRiskCaptchaCleared: async () => {},
      clickSubmit: vi.fn(async () => {}),
      confirmSubmitted: async () => null,
    }, {
      waitFor: async (fn: any) => (await fn()) || null,
      call: async (method: string) => {
        if (method === 'findSubmitButton') return { ok: true, enabled: true }
        if (method === 'findMessageBox') return { ok: true, text: '确认发布吗' }
        return { ok: false }
      }
    })
    await expect(uBox.submitStrict()).rejects.toThrow(/二次确认弹窗/)
  })

  it('waitSubmissionLanded 120s 未落地时抛错阻止换页，不把未确认提交当成功', async () => {
    const { u } = makeUploader({}, {
      waitFor: async () => null,
    })
    await expect(u.waitSubmissionLanded()).rejects.toThrow(/120s 内未确认/)
  })

  it('confirmSubmitted 只认 waitAuto/submitting/submitLanded 正信号', async () => {
    const mk = (status: any, landed: any) => makeUploader({}, {
      waitFor: async (fn: any) => (await fn()) || null,
      call: async (method: string) => (method === 'uploadStatus' ? status : landed),
    })
    expect(await mk({ waitAuto: false, submitting: false }, { text: '' }).u.confirmSubmitted()).toBeNull()
    expect(await mk({ waitAuto: true, submitting: false }, {}).u.confirmSubmitted()).toEqual({ how: 'waitAuto' })
    expect(await mk({ waitAuto: false, submitting: true }, {}).u.confirmSubmitted()).toEqual({ how: 'submitting' })
    expect(await mk({ waitAuto: false, submitting: false }, { text: '投稿成功' }).u.confirmSubmitted()).toEqual({ how: 'landed' })
  })

  it('一稿一页跑 2 个视频：各自走主上传区与 1 卡片断言，第 2 个新开独立标签页（绝不导航上一页），标题/封面各用各的', async () => {
    const order: string[] = []
    const titleArgs: string[] = []
    const coverArgs: string[] = []
    const verifyArgs: Array<number | undefined> = []

    const mkDriver = (): any => ({
      conn: { isClosed: false },
      screenshot: async () => null,
      sleep: async () => {},
      ensureAgent: async () => {},
      navigate: async (url: string) => { order.push(`navigate:${url}`) },
      waitForOrThrow: async (fn: any) => fn(),
      setFileToInput: async (files: string[]) => { order.push(`setVideo:${files[0]}`) },
      setFileViaAddVideo: async (files: string[]) => { order.push(`setAddVideo:${files[0]}`) },
      call: async (method: string) => {
        if (method === 'findVideoInput') return { ok: true, primary: true, selector: '.bcc-upload-wrapper input' }
        if (method === 'findTitleInput') return { ok: true }
        if (method === 'countTaskCards') return { count: 1, texts: ['a'] }
        return { ok: true }
      }
    })
    const driverB = mkDriver()

    const { u } = makeUploader({
      waitRiskCaptchaCleared: async () => {},
      dismissDraftRecovery: async () => { order.push('dismissDraft') },
      assertCardCount: async (n: number, stage: string) => { order.push(`assert:${n}:${stage}`) },
      setTitleStrict: async (t: string) => { titleArgs.push(t); order.push('title') },
      setDeclarationStrict: async () => { order.push('decl') },
      setVisibilityStrict: async () => { order.push('vis') },
      setCoverStrict: async (p: string) => { coverArgs.push(p); order.push('cover'); return { ratio43: null, ratio169: null } },
      ensureFormFilled: async () => { order.push('review'); return { ratio43: null, ratio169: null } },
      verifyBeforeSubmit: async (_t: string, cards?: number) => { verifyArgs.push(cards); order.push(`verify:${u.d === driverB ? 'B' : 'A'}`) },
      submitStrict: async () => { order.push(`submit:${u.d === driverB ? 'B' : 'A'}`) },
    }, mkDriver(), {}, async () => { order.push('newPage'); return driverB })

    const r = await u.runBatch([{ path: 'D:/a.mp4' }, { path: 'D:/b.mp4' }])
    expect(r.ok, JSON.stringify(r.results.map((x: any) => x.error))).toBe(true)
    expect(r.succeeded).toBe(2)

    // 两个视频都走主上传区（一个视频一个稿件，绝不走「添加视频」分P），不再点卡片
    expect(order).toContain('setVideo:D:/a.mp4')
    expect(order).toContain('setVideo:D:/b.mp4')
    expect(order).not.toContain('setAddVideo:D:/b.mp4')

    // 第 2 个在第 1 个 submit 完成之后先新开标签页再用新页 setVideo（绝不 navigate 上一页）
    const firstSubmit = order.indexOf('submit:A')
    const secondSubmit = order.indexOf('submit:B')
    const iNewPage = order.indexOf('newPage')
    const iSet2 = order.indexOf('setVideo:D:/b.mp4')
    expect(order.some((x) => x.startsWith('navigate:'))).toBe(false)
    expect(iNewPage).toBeGreaterThan(firstSubmit)
    expect(iNewPage).toBeLessThan(iSet2)
    expect(iSet2).toBeLessThan(secondSubmit)
    expect(order.filter((x) => x === 'newPage')).toHaveLength(1)
    // 第 2 个视频的终检在独立新页上做
    expect(order).toContain('verify:B')

    // 每个视频写文件前都清草稿并断言 0 卡片，表单阶段断言 1 卡片
    expect(order.filter((x) => x === 'assert:0:上传前')).toHaveLength(2)
    expect(order.filter((x) => x === 'assert:1:上传视频后')).toHaveLength(2)
    expect(verifyArgs).toEqual([1, 1])

    // 标题/封面按各自视频传参，所有表单与复核步骤都在各自「投稿」之前
    expect(titleArgs).toEqual(['a', 'b'])
    expect(coverArgs).toEqual(['D:/a.mp4', 'D:/b.mp4'])
    for (const label of ['title', 'decl', 'vis', 'cover', 'review']) {
      expect(order.indexOf(label)).toBeLessThan(firstSubmit)
      expect(order.lastIndexOf(label)).toBeLessThan(secondSubmit)
      expect(order.lastIndexOf(label)).toBeGreaterThan(firstSubmit)
    }
    expect(order.indexOf('verify:A')).toBeLessThan(firstSubmit)
    expect(order.indexOf('verify:B')).toBeGreaterThan(firstSubmit)
    expect(order.indexOf('verify:B')).toBeLessThan(secondSubmit)
  })

  it('提前投稿模式：不等上传完成直接点投稿、不等落地；第 2 个视频新开独立标签页而不是导航（不打断上一页自动提交）', async () => {
    const order: string[] = []
    const mkDriver = (tag: string): any => ({
      conn: { isClosed: false },
      screenshot: async () => null,
      sleep: async () => {},
      ensureAgent: async () => {},
      call: async (method: string) => {
        if (method === 'findVideoInput') return { ok: true, primary: true, selector: '.bcc-upload-wrapper input' }
        if (method === 'findSubmitButton') return { ok: true, enabled: true, c: { x: 1, y: 1 } }
        return { ok: true }
      },
      waitFor: async (fn: any) => (await fn()) || null,
      waitForOrThrow: async (fn: any) => fn(),
      setFileToInput: async (files: string[]) => { order.push(`setVideo:${tag}:${files[0]}`) },
      navigate: async (url: string) => { order.push(`navigate:${url}`) },
    })
    const driverA = mkDriver('A')
    const driverB = mkDriver('B')
    const u: any = new BiliUploader(
      driverA,
      { visibility: '仅自己可见', strictVerify: true },
      () => {},
      async () => { order.push('newPage'); return driverB }
    )
    Object.assign(u, {
      waitRiskCaptchaCleared: async () => {},
      dismissDraftRecovery: async () => {},
      assertCardCount: async () => {},
      setTitleStrict: async () => {},
      setDeclarationStrict: async () => {},
      setVisibilityStrict: async () => {},
      setCoverStrict: async () => ({ ratio43: null, ratio169: null }),
      ensureFormFilled: async () => ({ ratio43: null, ratio169: null }),
      verifyBeforeSubmit: async () => {},
      waitUploadComplete: async () => { order.push('waitUpload') },
      clickSubmit: async () => { order.push(`click:${u.d === driverA ? 'A' : 'B'}`) },
      confirmSubmitted: async () => ({ how: 'waitAuto' }),
      waitSubmissionLanded: async () => { order.push('landed') },
    })
    const r = await u.runBatch([{ path: 'D:/a.mp4' }, { path: 'D:/b.mp4' }])
    expect(r.ok, JSON.stringify(r.results.map((x: any) => x.error))).toBe(true)
    expect(r.succeeded).toBe(2)
    expect(order).not.toContain('waitUpload')
    expect(order).not.toContain('landed')
    expect(order.some((x) => x.startsWith('navigate:'))).toBe(false)
    // 第 1 个用原页 driverA；第 2 个先 newPage 再用 driverB 上传/点投稿
    expect(order.filter((x) => x.startsWith('click:') || x === 'newPage' || x.startsWith('setVideo:'))).toEqual([
      'setVideo:A:D:/a.mp4', 'click:A', 'newPage', 'setVideo:B:D:/b.mp4', 'click:B',
    ])
  })

  it('dismissDraftRecovery 多轮轮询遇到草稿弹窗时点击「不用了」并等弹窗消失', async () => {
    let probes = 0
    const clicked: any[] = []
    const { u } = makeUploader({}, {
      clickAt: async (c: any) => { clicked.push(c) },
      waitFor: async (fn: any) => fn(),
      call: async (method: string) => {
        if (method === 'findDraftResumeDialog') {
          probes++
          // 第 1 轮未出现 -> 第 2 轮出现并点击 -> 点击后查询消失
          return probes === 2 ? { present: true, ok: true, text: '不用了', c: { x: 12, y: 34 } } : { present: false }
        }
        return { ok: true }
      },
      sleep: async () => {}
    })
    await u.dismissDraftRecovery()
    expect(clicked).toEqual([{ x: 12, y: 34 }])
  })

  it('assertCardCount 只读断言，数量不符时报错提示人工关闭而不删除卡片', async () => {
    const { u } = makeUploader({}, {
      call: async (method: string) => (method === 'countTaskCards' ? { count: 3, texts: ['a', 'b', 'c'] } : { ok: true })
    })
    await expect(u.assertCardCount(1, '上传前')).rejects.toThrow(/请把「发布视频」页面上多余的卡片关掉/)
    await expect(u.assertCardCount(3, '上传前')).resolves.toBeUndefined()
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
