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

  it('CDP 投稿不弹旧插件进度浮层，且日志落盘', () => {
    // 旧 UploadModal 文案是「B站插件正在投稿 / 请勿关闭B站投稿页面」——
    // CDP 方案既不是插件、也允许黑屏，弹出来只误导并遮挡实时日志。
    const home = readFileSync(resolve(__dirname, '../src/renderer/src/pages/Home.tsx'), 'utf-8')
    const handler = home.slice(home.indexOf('const handleUpload'), home.indexOf('setUploading(true)'))
    expect(handler).toContain("uploadEngine === 'cdp'")
    expect(handler).toContain('setShowUploadModal(false)')
    expect(handler).toContain('setBiliLogs([])')

    // 报错必须能从文件读回，不能只留在被遮挡的浮层里
    const main = readFileSync(resolve(__dirname, '../src/main/index.ts'), 'utf-8')
    expect(main).toContain('bili-cdp.log')
    expect(main).toContain('appendFileSync(logFile')
  })

  it('批量循环之外的失败也要截图留证', () => {
    const idx = readFileSync(resolve(__dirname, '../src/main/biliUploader/index.ts'), 'utf-8')
    expect(idx).toContain("screenshot('fatal'")
    expect(idx).toContain('投稿中断')
  })

  it('封面路径：setFileInputFiles 后补派发 input/change（视频路径严禁这么做）', () => {
    // 封面弹窗里是普通 input，收不到事件就不预览；这条补派发只对封面成立。
    // 视频上传绝不能走这条路 —— 见下面「伪造事件会重复入队」那条用例。
    const drv = readFileSync(resolve(__dirname, '../src/main/biliUploader/driver.ts'), 'utf-8')
    expect(drv).toContain('DOM.setFileInputFiles')
    expect(drv).toContain(`new Event('input', opts)`)
    expect(drv).toContain(`new Event('change', opts)`)
    expect(drv).toContain('composed: true')
    // 事件派发必须在 setFileInputFiles 之后
    expect(drv.indexOf('DOM.setFileInputFiles')).toBeLessThan(drv.indexOf(`new Event('change'`))
  })

  it('遇到 B站 风控验证码会暂停等人工完成，而不是硬跑成超时', () => {
    // 2026-12-05 12:40 实测：频繁打开投稿页后 <body> 变成 risk-captcha-adapt-pc，
    // 整页只剩验证码，所有探针都取不到表单。硬跑只会等 600s 报「未找到主上传入口」。
    expect(PAGE_AGENT_SOURCE).toContain('findRiskCaptcha')
    // 判据必须是「真有可见的验证码面板」，绝不能只看 body 的 risk-captcha 样式钩子类
    // （2026-12-05 12:43 自己踩过：那个类在正常投稿页也一直挂着，误判成验证码白等 10 分钟）
    expect(PAGE_AGENT_SOURCE).toContain('[class*="risk-captcha"]:not(body)')
    expect(PAGE_AGENT_SOURCE).not.toContain('/risk-captcha/.test(cls)')
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    expect(up).toContain('waitRiskCaptchaCleared')
    expect(up).toContain('请在窗口里完成验证')
    // 三个关键位置都要检查：上传前 / 添加分P前 / 投稿前
    const hits = up.split('waitRiskCaptchaCleared(').length - 1
    expect(hits).toBeGreaterThanOrEqual(4) // 含定义本身
    expect(up).toContain("waitRiskCaptchaCleared('上传前')")
    expect(up).toContain("waitRiskCaptchaCleared('分P上传前')")
    expect(up).toContain("waitRiskCaptchaCleared('投稿前')")
    // 要把窗口拉到前台，否则用户根本看不见验证码
    const drv = readFileSync(resolve(__dirname, '../src/main/biliUploader/driver.ts'), 'utf-8')
    expect(drv).toContain('Page.bringToFront')
  })

  it('开跑前必须保证页面 0 卡片，且每次开新标签并关掉旧投稿页', () => {
    // 2026-12-05 12:51 真实事故：手动开的窗口 + App 自己开的窗口，两个投稿页并存，
    // CDP 复用到不干净的那个（还带着上次的卡片），一上传就变成 3 个一模一样的视频。
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    expect(up).toContain('ensureCleanPage')
    // 必须在上传文件之前清场
    expect(up.indexOf('ensureCleanPage()')).toBeLessThan(up.indexOf("setFileToInput([task.path], 'video')"))

    const br = readFileSync(resolve(__dirname, '../src/main/biliUploader/browser.ts'), 'utf-8')
    // 不再复用旧标签（复用会带进上次的上传任务）
    expect(br).not.toContain('优先复用已经打开的投稿页')
    expect(br).toContain("'Target.createTarget'")
    expect(br).toContain("'Target.closeTarget'")
    // reload 清不掉卡片（实测仍旧 1 张），别再用它当清场手段
    expect(up).not.toContain('this.d.reload()')
  })

  it('分P 上传走「添加视频」按钮（分P 态 B站 把上传区隐藏成 0x0）', () => {
    // 2026-12-05 实测：进分P 编辑态后 .video-entrance 被设成 display:none，
    // .bcc-upload-wrapper 从 960x425 变成 0x0，真实点击无处可落。
    // 点「添加分P」不会展开它；点列表右上角「添加视频」直接弹文件选择框。
    expect(PAGE_AGENT_SOURCE).toContain('findAddVideoButton')
    expect(PAGE_AGENT_SOURCE).toContain("t !== '添加视频'")
    const drv = readFileSync(resolve(__dirname, '../src/main/biliUploader/driver.ts'), 'utf-8')
    expect(drv).toContain("'findAddVideoButton'")
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    // 不再点「添加分P」
    expect(up).not.toContain('已点击「添加分P」')
  })

  it('视频上传严禁「写 input + 伪造事件」兜底（会让 B站 把同一个视频重复入队）', () => {
    // 2026-12-05 受控实验（scripts/probe-dispatch-count.ts，同一个测试视频读 .task 卡片数）：
    //   真 file chooser（isTrusted 的 change）→ 1 张
    //   伪造 change ×1                        → 2 张
    //   伪造 input + change                   → 0 张（根本不上传）
    //   伪造 (input+change) ×2                → 5 张
    const drv = readFileSync(resolve(__dirname, '../src/main/biliUploader/driver.ts'), 'utf-8')
    expect(drv).not.toContain('回退到直接写 input')
    // 视频分支脚本体内不允许出现任何 dispatchEvent
    const videoPart = drv.slice(drv.indexOf("if (picker === 'video')"), drv.indexOf('// 以下只剩封面路径'))
    expect(videoPart).toContain('setVideoViaFileChooser(files)')
    expect(videoPart).toContain('throw new Error')
    expect(videoPart).not.toContain('dispatchEvent')
  })

  it('findVideoInput 严格模式只认主上传入口，不退回 buploader 备用 input', () => {
    // 2026-12-05 真实投稿踩坑：页面落地瞬间 .bcc-upload-wrapper 还没渲染，
    // 旧选择器退而求其次命中了一直挂着的 name="buploader" input（accept 里也有 mp4）。
    // 给它塞文件后 B站 完全不响应，日志却显示「找到上传入口」。
    function fakeInput(name: string, accept: string, wrapped: boolean) {
      return {
        name,
        accept,
        getAttribute(k: string) {
          if (k === 'name') return name
          if (k === 'accept') return accept
          return null
        },
        closest(sel: string) {
          if (sel === '.bcc-upload-wrapper') return wrapped ? { className: 'bcc-upload-wrapper' } : null
          return null
        },
      }
    }
    const prevWin = (globalThis as any).window
    const prevDoc = (globalThis as any).document
    function loadAgent(inputs: unknown[]) {
      const win: any = {}
      ;(globalThis as any).window = win
      // 探针是运行时查 DOM 的，stub 必须一直保留到断言结束
      ;(globalThis as any).document = { querySelectorAll: () => inputs }
      new Function('return (' + PAGE_AGENT_SOURCE + ')')()
      return win
    }
    try {
      const spare = fakeInput('buploader', 'video/*,.mp4,.flv', false)
      const primary = fakeInput('', 'video/*,.mp4', true)

      // 只有备用 input 时，严格模式必须继续等（就绪判据就靠这个）
      const early = loadAgent([spare])
      expect(early.__biliAgent.findVideoInput(true)).toMatchObject({ ok: false })
      expect(early.__biliAgent.findVideoInput(false)).toMatchObject({ ok: true, primary: false })

      // 两者都在时，必须选 wrapper 里的那个
      const ready = loadAgent([spare, primary])
      const r = ready.__biliAgent.findVideoInput(true)
      expect(r).toMatchObject({ ok: true, primary: true, selector: '.bcc-upload-wrapper input[type="file"]' })
      expect(ready.__biliAgentInput).toBe(primary)
    } finally {
      ;(globalThis as any).window = prevWin
      ;(globalThis as any).document = prevDoc
    }
  })

  it('就绪判据与首视频上传都走 findVideoInput(true)', () => {
    const idx = readFileSync(resolve(__dirname, '../src/main/biliUploader/index.ts'), 'utf-8')
    expect(idx).toContain("findVideoInput', true")
    expect(idx).toContain('input.primary')
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    // 首视频必须先确认主上传入口；分P 走的是「添加视频」按钮，不再等这个 input
    expect(up).toMatch(/findVideoInput', true/)
    expect(up).not.toContain('找到分P输入框')
  })

  it('事件派发必须在 setFileInputFiles 的同一个 objectId 上', () => {
    // 回到 window.__biliAgentInput 引用会因 Vue 重渲染「脱离 DOM」（2026-12-05 第二次踩坑）。
    const drv = readFileSync(resolve(__dirname, '../src/main/biliUploader/driver.ts'), 'utf-8')
    expect(drv).toContain("'Runtime.callFunctionOn'")
    expect(drv).toContain('objectId: result.objectId')
    expect(drv).toContain('functionDeclaration')
    expect(drv.indexOf('DOM.setFileInputFiles')).toBeLessThan(drv.indexOf("'Runtime.callFunctionOn'"))
  })

  it('可见范围必须先展开「更多设置」，且选中判据认 box-checked', () => {
    // B站 新版把可见范围收进 div.setting（默认 display:none），不展开 rect 全是 0x0，
    // 真实点击必然报「点击目标不可见」。另外选中态类名是 check-radio-v2-box-checked，
    // 用 classList.contains('checked') 永远读成未选中（2026-12-05 两次实测踩坑）。
    expect(PAGE_AGENT_SOURCE).toContain('findMoreSettingsToggle')
    expect(PAGE_AGENT_SOURCE).toContain('clickMoreSettingsToggle')
    expect(PAGE_AGENT_SOURCE).toContain('clickVisibility')
    expect(PAGE_AGENT_SOURCE).toContain('box-checked')
    // 不能只认容器上的独立 checked 类（选中态实际落在 box 的 -checked 上）
    expect(PAGE_AGENT_SOURCE).toMatch(/box-checked\/\.test\(boxCls\)/)
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    expect(up).toContain('expandMoreSettings')
    expect(up).toContain("'clickVisibility'")
  })

  it('上传前必须处理 B站 草稿恢复询问框（否则一次上传变两个分P）', () => {
    expect(PAGE_AGENT_SOURCE).toContain('findDraftResumeDialog')
    expect(PAGE_AGENT_SOURCE).toContain('未提交的视频')
    expect(PAGE_AGENT_SOURCE).toContain('countTaskCards')
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    expect(up).toContain('dismissDraftRecovery')
    // 必须在设置文件之前调用
    expect(up.indexOf('dismissDraftRecovery()')).toBeLessThan(up.indexOf("setFileToInput([task.path], 'video')"))
    // 弹框渲染有延迟，必须轮询多轮，不能只查一次
    const fn = up.slice(up.indexOf('private async dismissDraftRecovery'), up.indexOf('private async assertSingleTaskCard'))
    expect(fn).toMatch(/round <= 3|for \(let round/)
  })

  it('上传后校验分P 卡片数，被重复入队时中止而不是把重复视频投出去', () => {
    // 2026-12-05 12:05 真实事故：稿件里出现了 3 个一模一样的视频
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    expect(up).toContain('assertSingleTaskCard')
    expect(up).toContain('本次上传被重复入队了')
    // 必须在「表单已就绪」之后立刻校验
    expect(up.indexOf("this.onLog('表单已就绪')")).toBeLessThan(up.indexOf('assertSingleTaskCard()'))
  })

  it('投稿前终检也要拦分P 卡片数（最后一道关，宁可失败也不投重复视频）', () => {
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    const fn = up.slice(up.indexOf('private async verifyBeforeSubmit'), up.indexOf('private async submitStrict'))
    expect(fn).toContain("'countTaskCards'")
    expect(fn).toContain('本次上传被重复入队了')
    // 卡片数检查必须排在标题/声明/可见范围之前，最早失败最早提示
    expect(fn.indexOf('countTaskCards')).toBeLessThan(fn.indexOf("'readTitle'"))
  })

  it('「立即投稿」要收集全部候选，优先可见且未禁用的那个', () => {
    // 页面上同时存在桌面底栏 + 隐藏布局的多份「立即投稿」，findExactText 只取第一个，
    // 命中隐藏节点时 rect 是 0x0 → 报「点击目标不可见」（2026-12-05 12:17 第 1 个视频就死在这）。
    const src = PAGE_AGENT_SOURCE
    const start = src.indexOf('findSubmitButton()')
    const body = src.slice(start, start + 2200)
    expect(body).toContain('createTreeWalker')
    expect(body).toContain("'立即投稿'")
    // 三个优先级：可见+启用 → 可见 → 兜底第一个
    expect(body).toMatch(/w > 0 && cands\[i\]\.h > 0 && cands\[i\]\.enabled/)
    expect(body).toMatch(/w > 0 && cands\[j\]\.h > 0/)
    expect(body).toContain('candidates: cands.length')
  })

  it('重试点击「立即投稿」拿不到坐标时回退上一次坐标，不把 undefined 交给 clickAt', () => {
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    const fn = up.slice(up.indexOf('private async submitStrict'), up.indexOf('// ===================== 步骤包装'))
    expect(fn).toContain('let target: Rect | undefined = btn.c')
    expect(fn).toContain('if (again.ok && again.c) target = again.c')
    expect(fn).toContain('if (!target) throw new Error')
  })

  it('视频上传走 file chooser 拦截（isTrusted），旧路径仅作兜底', () => {
    // 伪造 Event 的 isTrusted=false，B站 上传时灵时不灵；
    // 拦截 file chooser + backendNodeId 设置文件才是浏览器认可的用户选文件。
    const drv = readFileSync(resolve(__dirname, '../src/main/biliUploader/driver.ts'), 'utf-8')
    expect(drv).toContain('Page.setInterceptFileChooserDialog')
    expect(drv).toContain('Page.fileChooserOpened')
    expect(drv).toContain('backendNodeId')
    expect(drv).toContain('setVideoViaFileChooser')
    // 调用点必须在「直接写 input」分支之前
    expect(drv.indexOf('await this.setVideoViaFileChooser(files)')).toBeGreaterThan(0)
    expect(drv.indexOf('await this.setVideoViaFileChooser(files)')).toBeLessThan(drv.indexOf('const registered = await this.eval'))
  })

  it('封面/分P/投稿按钮定位前必须滚进视口', () => {
    // 可见范围步骤会把页面滚到底部，封面在视口外时 rect.top 为负，
    // 真实鼠标点击会落到浏览器工具栏（2026-12-05 真实投稿：封面弹窗三次都没打开）。
    const src = PAGE_AGENT_SOURCE
    for (const fn of ['findCoverEntry', 'findAddPartButton', 'findSubmitButton']) {
      const start = src.indexOf(fn + '()')
      expect(start).toBeGreaterThan(0)
      const body = src.slice(start, start + 1200)
      expect(body).toContain('scrollIntoView')
    }
  })

  it('滚动定位统一用 behavior:instant（页面有 smooth 滚动，否则坐标会偏）', () => {
    expect(PAGE_AGENT_SOURCE).toContain("behavior: 'instant'")
  })

  it('创作声明成功判据只看显示值，不看菜单是否收起', () => {
    // bcc-select 选项常驻 DOM（h=0 也算命中），菜单收起后 findDeclarationOption 仍返回 ok。
    // 2026-12-05 11:09 真实投稿：显示已是「内容无需标注」、菜单已收起，却被判失败连点三次。
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    const block = up.slice(up.indexOf('const applied = await this.d.waitFor('), up.indexOf("'点击后未生效，尝试下一个触发区域'"))
    expect(block).toContain("'readDeclaration'")
    expect(block).not.toMatch(/this\.d\.call[^\n]*findDeclarationOption/)
    expect(up).toContain('读回 ok=${final.ok}')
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
