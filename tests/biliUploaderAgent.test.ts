import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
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

  it('登录态判定基于域名/登录表单，而非正文关键词', () => {
    // 正文关键词会把已登录误判成未登录（创作中心页面文案里本来就有「登录」字样），
    // 导致就绪等待永远超时 —— 2026-12-05 实测踩过。
    expect(PAGE_AGENT_SOURCE).toContain('passport\\.bilibili\\.com')
    expect(PAGE_AGENT_SOURCE).toContain('isLoginPage')
    expect(PAGE_AGENT_SOURCE).not.toContain('loginHint')
    // 不能再用 innerText 关键词判断登录
    expect(PAGE_AGENT_SOURCE).not.toMatch(/扫码登录.*innerText|innerText.*扫码登录/)
  })

  it('就绪判据不依赖标题框（落地页上传前没有标题框）', () => {
    // probe 仍返回 titleInputs 供诊断，但 index.ts 的就绪判据必须用 findVideoInput
    const idx = readFileSync(resolve(__dirname, '../src/main/biliUploader/index.ts'), 'utf-8')
    expect(idx).toContain('findVideoInput')
    expect(idx).toContain('isLoginPage')
    // 就绪等待块里不能出现 titleInputs 判据
    const readyBlock = idx.slice(idx.indexOf('等待投稿页就绪'), idx.indexOf('页面状态: visibility'))
    expect(readyBlock).not.toContain('titleInputs')
    expect(readyBlock).toContain('findVideoInput')
  })

  it('批量循环之外的失败也要截图留证', () => {
    const idx = readFileSync(resolve(__dirname, '../src/main/biliUploader/index.ts'), 'utf-8')
    expect(idx).toContain("screenshot('fatal'")
    expect(idx).toContain('投稿中断')
  })

  it('DOM.setFileInputFiles 后必须补派发 input/change 事件', () => {
    // CDP 只写 files 不派发事件，B站 Vue 组件收不到通知 → 一直等表单到超时。
    // 旧扩展方案用 dispatchEvent，移植时漏掉过（2026-12-05 真实投稿踩坑）。
    const drv = readFileSync(resolve(__dirname, '../src/main/biliUploader/driver.ts'), 'utf-8')
    expect(drv).toContain('DOM.setFileInputFiles')
    expect(drv).toContain(`new Event('input', opts)`)
    expect(drv).toContain(`new Event('change', opts)`)
    expect(drv).toContain('composed: true')
    // 事件派发必须在 setFileInputFiles 之后
    expect(drv.indexOf('DOM.setFileInputFiles')).toBeLessThan(drv.indexOf(`new Event('change'`))
  })

  it('创作声明必须用精确 .bcc-select，不能用 [class*="select"]', () => {
    // 页面上 task-selected / hot-tag-selected 会先命中，点它们完全无效
    // （2026-12-05 真实投稿连点 4 个无关区域全失败）
    expect(PAGE_AGENT_SOURCE).toContain("row.querySelector('.bcc-select, .el-select')")
    expect(PAGE_AGENT_SOURCE).not.toContain("row.querySelector('.el-select, .bcc-select, [class*=\"select\"]')")
  })

  it('选项高度为 0 时也能命中并派发完整事件序列', () => {
    // bcc-select 靠 CSS 过渡展开，页面后台时 rAF 暂停 → option 高度恒为 0。
    // 真实坐标点击会落空，必须用 DOM 事件序列直接派发到 li。
    expect(PAGE_AGENT_SOURCE).toContain('inOptionList')
    expect(PAGE_AGENT_SOURCE).toContain('clickDeclarationOption()')
    expect(PAGE_AGENT_SOURCE).toContain("new MouseEvent('mousedown', opts)")
    expect(PAGE_AGENT_SOURCE).toContain("new MouseEvent('mouseup', opts)")
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    expect(up).toContain("'clickDeclarationOption'")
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
