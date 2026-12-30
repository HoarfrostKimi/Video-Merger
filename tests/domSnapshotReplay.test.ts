import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
// @ts-expect-error jsdom 已安装（纯运行时测试依赖）
import { JSDOM } from 'jsdom'
import { PAGE_AGENT_SOURCE } from '../src/main/biliUploader/pageAgent'

/**
 * 真实 DOM 快照回放测试：
 * 与 tests/ 里手写的假 El 桩不同，这里用标准 DOM 实现（jsdom：真 TreeWalker / classList / closest / addEventListener），
 * 加载从真实 B站页面结构提取并脱敏的 HTML 快照，直接注入生产 PAGE_AGENT_SOURCE 跑探针。
 */
function loadSnapshot(file: string, opts: { innerHeight?: number } = {}) {
  const html = readFileSync(resolve(__dirname, 'fixtures/dom', file), 'utf-8')
  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'https://member.bilibili.com/platform/upload/video/frame',
  })
  const { window } = dom
  Object.defineProperty(window, 'innerWidth', { value: 1443, configurable: true })
  if (opts.innerHeight) {
    Object.defineProperty(window, 'innerHeight', { value: opts.innerHeight, configurable: true })
  }
  // 用快照里标注的 data-rect 还原真实布局尺寸，避免 jsdom 默认全部 0x0 被判不可见
  window.document.querySelectorAll('[data-rect]').forEach((el: any) => {
    const [x, y, w, h] = String(el.getAttribute('data-rect')).split(',').map(Number)
    el.getBoundingClientRect = () => ({
      x, y, width: w, height: h, left: x, top: y, right: x + w, bottom: y + h,
      toJSON: () => ({}),
    })
  })
  // jsdom 默认未实现 innerText，探针用 innerText 读可见正文，这里映射到 textContent
  Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
    configurable: true,
    get(this: any) { return this.textContent || '' },
  })
  window.eval(PAGE_AGENT_SOURCE)
  return {
    win: window,
    doc: window.document,
    agent: (window as any).__biliAgent,
    close: () => window.close(),
  }
}

describe('封面快照回放：真实 DOM 上的画布状态与出图判定', () => {
  it('cover-half-43（4:3 有图/16:9 空盒）：43 filled=true、169 filled=false，不再跨容器误判', () => {
    const { agent, close } = loadSnapshot('cover-half-43.html')
    try {
      expect(agent.coverRatioPanel('43')).toMatchObject({ ok: true, active: true, how: 'class' })
      expect(agent.coverRatioPanel('169')).toMatchObject({ ok: true, active: false, how: 'empty-exact' })
      expect(agent.coverPanelFilled('43').filled).toBe(true)
      expect(agent.coverPanelFilled('169')).toMatchObject({ ok: true, filled: false, count: 0 })
    } finally { close() }
  })

  it('cover-both-filled（两块画布都有 fabric canvas）：43/169 都 filled=true，active 跟随 DOM 切换到 16:9', () => {
    const { agent, close } = loadSnapshot('cover-both-filled.html')
    try {
      expect(agent.coverRatioPanel('43').active).toBe(false)
      expect(agent.coverRatioPanel('169').active).toBe(true)
      expect(agent.coverPanelFilled('43').filled).toBe(true)
      expect(agent.coverPanelFilled('169').filled).toBe(true)
    } finally { close() }
  })

  it('封面「完成」按钮是 div.button.submit：findCoverConfirm 能定位，clickCoverConfirmDom 只触发一次真实监听', () => {
    const { doc, agent, win, close } = loadSnapshot('cover-both-filled.html', { innerHeight: 874 })
    try {
      const found = agent.findCoverConfirm()
      expect(found.ok).toBe(true)
      expect(found.enabled).toBe(true)
      expect(found.inViewport).toBe(true)
      expect(found.c.x).toBe(1265)
      expect(found.c.y).toBe(798)

      let clicks = 0
      const btn = doc.querySelector('.button.submit')!
      btn.addEventListener('click', () => { clicks++ })
      const r = agent.clickCoverConfirmDom()
      expect(r.ok).toBe(true)
      expect(clicks).toBe(1)
    } finally { close() }
  })

  it('窗口变矮（innerHeight=834）时 footer 中心 y=838 报 inViewport=false，但 clickCoverConfirmDom 仍可完成点击', () => {
    const { doc, agent, close } = loadSnapshot('cover-both-filled.html', { innerHeight: 834 })
    try {
      // 模拟按钮随窗口挤压落到 y=820（中心 838 > 834），scrollIntoView 在 jsdom 未定义但探针做了判空保护
      const btn = doc.querySelector('.button.submit') as any
      btn.getBoundingClientRect = () => ({ x: 1220, y: 820, width: 90, height: 36, left: 1220, top: 820, right: 1310, bottom: 856, toJSON: () => ({}) })
      const found = agent.findCoverConfirm()
      expect(found.inViewport).toBe(false)
      expect(found.c.y).toBe(838)

      let clicks = 0
      btn.addEventListener('click', () => { clicks++ })
      expect(agent.clickCoverConfirmDom().ok).toBe(true)
      expect(clicks).toBe(1)
    } finally { close() }
  })

  it('可见范围快照：active/checked token 精确判定，inactive 与 unchecked 不误判为选中', () => {
    const { agent, close } = loadSnapshot('visibility-options.html')
    try {
      expect(agent.findVisibility('公开可见')).toMatchObject({ ok: true, active: false })
      expect(agent.findVisibility('仅自己可见')).toMatchObject({ ok: true, active: true })
      expect(agent.findVisibility('仅互关可见')).toMatchObject({ ok: true, active: false })
    } finally { close() }
  })
})

describe('提交状态快照回放：B站「等待视频上传完后会自动提交」文案识别', () => {
  it('submit-wait-auto：uploadStatus 与 submitLanded 的 waitAuto 都为 true，未误判为已落地成功', () => {
    const { agent, close } = loadSnapshot('submit-wait-auto.html')
    try {
      expect(agent.uploadStatus().waitAuto).toBe(true)
      expect(agent.submitLanded().waitAuto).toBe(true)
      expect(agent.submitLanded().text).toBe('')
    } finally { close() }
  })

  it('普通上传中表单页不误判为 waitAuto；出现投稿成功文案时 submitLanded 给出落地信号', () => {
    const { doc, agent, close } = loadSnapshot('submit-wait-auto.html')
    try {
      const tip = doc.querySelector('.waiting-tip')!
      tip.textContent = '视频上传中 42%'
      expect(agent.uploadStatus().waitAuto).toBe(false)
      expect(agent.submitLanded().text).toBe('')

      tip.textContent = '投稿成功，稿件审核中'
      expect(agent.submitLanded().text).toBeTruthy()

      // 2026-12-30 实测成功页文案是「稿件投递成功」（投递，不是投稿），也必须认作落地
      tip.textContent = '稿件投递成功'
      expect(agent.submitLanded().text).toBeTruthy()
    } finally { close() }
  })
})
