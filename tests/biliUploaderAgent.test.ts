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
      'findCoverNotModified', 'coverRatioPanel', 'findCoverUploadEntry', 'coverSyncState',
      'findCoverClose', 'findSubmitButton', 'submitProgressShown', 'findMessageBox',
      'uploadStatus', 'clickSubmitButton', 'countTaskCards',
      'scrollIntoView', 'readFormErrors', 'snapshot',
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
    // CDP 方案既不是插件、也允许黑屏，弹出来只误导。
    const home = readFileSync(resolve(__dirname, '../src/renderer/src/pages/Home.tsx'), 'utf-8')
    const handler = home.slice(home.indexOf('const handleUpload'), home.indexOf('setUploading(true)'))
    expect(handler).toContain("uploadEngine === 'cdp'")
    expect(handler).toContain('setShowUploadModal(false)')
    // 2026-12-05 用户要求：界面上不再有日志面板，也不再订阅日志
    expect(home).not.toContain('setBiliLogs')
    expect(home).not.toContain('onBiliLog')

    // 报错必须能从文件读回，不能只留在界面上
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
    // 两个关键位置都要检查：上传前 / 投稿前（分P 流程已整条删除）
    const hits = up.split('waitRiskCaptchaCleared(').length - 1
    expect(hits).toBeGreaterThanOrEqual(3) // 含定义本身
    expect(up).toContain("waitRiskCaptchaCleared('上传前')")
    expect(up).toContain("waitRiskCaptchaCleared('投稿前')")
    // 要把窗口拉到前台，否则用户根本看不见验证码
    const drv = readFileSync(resolve(__dirname, '../src/main/biliUploader/driver.ts'), 'utf-8')
    expect(drv).toContain('Page.bringToFront')
  })

  it('开跑前必须断言页面 0 卡片，且每个视频都从干净页面开始', () => {
    // 2026-12-05 12:51 真实事故：手动开的窗口 + App 自己开的窗口，两个投稿页并存，复用到不干净的那个。
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    expect(up).toContain('assertCardCount')
    // 必须在设置文件之前断言
    expect(up.indexOf("assertCardCount(0, '上传前')")).toBeGreaterThan(0)
    expect(up.indexOf("assertCardCount(0, '上传前')")).toBeLessThan(up.indexOf("setFileToInput([task.path], 'video')"))

    const br = readFileSync(resolve(__dirname, '../src/main/biliUploader/browser.ts'), 'utf-8')
    // 每次都新建标签（并关掉所有旧投稿页），避免接管到脏页面
    expect(br).toContain("'Target.createTarget'")
    expect(br).toContain("'Target.closeTarget'")
    // reload 清不掉卡片（实测仍旧 1 张），别再用它当清场手段
    expect(up).not.toContain('this.d.reload()')

    // 2026-12-05 用户最终定调：**全程同一个页面**，不开新页、不关页
    // （「不需要开新的页面，你就直接填下个表单就行，会按顺序投稿的」）
    const idx = readFileSync(resolve(__dirname, '../src/main/biliUploader/index.ts'), 'utf-8')
    expect(idx).not.toContain('freshPage')
    expect(up).not.toContain('pageFactory')

    // 不再清整个共享 origin 的 indexeddb/local_storage（会抹掉被保留旧投稿标签的缓存）。
    // 改用「真 file chooser（防伪造 change 重复入队）+ dismissDraftRecovery + assertCardCount 硬断言」在本页兜底。
    expect(br).not.toContain("send('Storage.clearDataForOrigin'")
    expect(up).toContain('dismissDraftRecovery')
    expect(up).toContain("assertCardCount(expectedCards, '投稿前')")
  })

  it('全程同一个页面：第 2 个起点「添加视频」+ 点自己的卡片，填完就投稿（2026-12-05 用户最终定调）', () => {
    // 用户原话：「不需要开新的页面，你就直接填下个表单就行，会按顺序投稿的」
    //          「第二个不是 P，就是单纯第二个视频，用对应视频的封面就行」
    //          「每个 P 填完都点投稿」「声明每 P 都设，分区不动」
    // B站 的「基本设置」跟着当前选中的卡片走 → 第 2 个视频必须先点它自己的卡片再填表。
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    expect(up).toContain('runSingleVideo(task, res, i)')
    // 第 2 个起：不换页，点「添加视频」加进队列，再点那张卡片进它的表单
    expect(up).toContain('setFileViaAddVideo')
    expect(up).toContain("'findTaskCard', keyword")
    expect(up).not.toContain('await this.addPart(')
    expect(up).not.toContain("this.step('添加分P'")
    expect(up).not.toContain('buildSingleSubmission')

    // 每个视频走完整流程，标题 / 封面都用它自己的
    expect(up).toContain('this.setTitleStrict(res.title)')
    expect(up).toContain('this.setCoverStrict(task.path, res.name)')
    // 终检：第 1 个视频硬断言卡片数，第 2 个起只记日志（上一个投稿后卡片区可能被收起）
    expect(up).toContain('this.verifyBeforeSubmit(res.title, expectedCards)')
    expect(up).toContain("assertCardCount(expectedCards, '投稿前')")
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
    const fn = up.slice(up.indexOf('private async dismissDraftRecovery'), up.indexOf('private async assertCardCount'))
    expect(fn).toMatch(/round <= 3|for \(let round/)
  })

  it('每次批量开头清空「已投稿」记录（否则重试同一批视频会被静默跳过）', () => {
    // submitted 是 static Set，从不清空就会跨批次累积：用户拿同一批视频重试，
    // 每个都被「本批次已成功投稿，跳过」，日志看着像什么都没做（2026-12-05 踩坑）。
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    const fn = up.slice(up.indexOf('async runBatch'), up.indexOf('private async gotoFreshPage'))
    expect(fn).toContain('BiliUploader.submitted.clear()')
    expect(fn.indexOf('BiliUploader.submitted.clear()')).toBeLessThan(fn.indexOf('for (let i = 0'))
  })

  it('卡片数只做断言、不做删除：多了就中止并说清楚', () => {
    // 2026-12-05 事故史：12:05 投出 3 个一模一样的视频；13:06 又出现 3 张 / 6 张。
    // 真因是封面上传时对主视频 input 补派发 change（见 driver 里的注释），已修。
    // 修掉之后一个视频天然只入队一次 —— 所以这里没有任何删除逻辑，
    // 只有「不是 1 张就中止」的断言（用户要求：一个一个投，不需要删东西）。
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    expect(up).toContain('assertCardCount')
    expect(up).not.toContain('deleteTaskCard')
    expect(up).not.toContain('cleanupAllCards')
    expect(up).not.toContain('cleanupExtraCards')
    expect(up).not.toContain('assertSingleTaskCard')
    expect(up).not.toContain('assertOnlyThisVideo')
    // 必须在「表单已就绪」之后立刻校验首卡
    expect(up.indexOf("this.onLog('表单已就绪')")).toBeLessThan(up.indexOf("assertCardCount(expectedCards, '上传视频后')"))
    // 断言失败时要说清楚「卡片多了、请人工关掉」，不能默默往下投
    expect(up).toContain('期望 ${expected} 个')
  })

  it('程序不替用户删卡片（探针里根本没有删除相关的定位方法）', () => {
    // 用户原话：「为什么有删除啊，一个一个投不需要删除啊」。
    // 重复卡片的根因是封面上传时对主视频 input 补派发 change，修掉之后没有卡片需要删。
    expect(PAGE_AGENT_SOURCE).toContain('countTaskCards')
    expect(PAGE_AGENT_SOURCE).not.toContain('.task-delete')
    expect(PAGE_AGENT_SOURCE).not.toContain('delete-confirm-container')
    expect(PAGE_AGENT_SOURCE).not.toContain('findDeleteConfirm')
    // findTaskCard 只用来**选中**第 2 个视频的卡片（点它进它自己的表单），不做任何删除
    const cardFn = PAGE_AGENT_SOURCE.slice(
      PAGE_AGENT_SOURCE.indexOf('findTaskCard(keyword)'),
      PAGE_AGENT_SOURCE.indexOf('findTaskCard(keyword)') + 900
    )
    expect(cardFn).toContain('.task')
    expect(cardFn).not.toContain('removeChild')
    expect(cardFn).not.toContain('outerHTML =')
    expect(cardFn).not.toContain('.click()')
    // 卡片探针只读数量与名字，不做任何「选中 → 删」的动作
    const body = PAGE_AGENT_SOURCE.slice(PAGE_AGENT_SOURCE.indexOf('countTaskCards()'),
      PAGE_AGENT_SOURCE.indexOf('countTaskCards()') + 900)
    expect(body).toContain('.task')
    expect(body).not.toContain('removeChild')
    expect(body).not.toContain('outerHTML =')
  })

  it('投稿前终检也校验卡片数（最后一道关，宁可失败也不投重复视频）', () => {
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    const fn = up.slice(up.indexOf('private async verifyBeforeSubmit'), up.indexOf('private async submitStrict'))
    expect(fn).toContain("'countTaskCards'")
    expect(fn).toMatch(/cards\.count !== expectedCards/)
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

  it('一稿多P 的上传等待按「状态」判定，不能只数「上传完成」四个字', () => {
    // 2026-12-05 用户实测：507MB + 1GB 两个视频，卡片上只有「上传中 / 排队等待」，
    // 用 done === total 判定会一直判「没完成」，日志只剩 0/2 这么个干数字，
    // 用户看不出程序还在干活（追问「啥意思上传了两个视频也不处理」）。
    expect(PAGE_AGENT_SOURCE).toContain('allCardsUploaded')
    expect(PAGE_AGENT_SOURCE).toContain('settled')
    expect(PAGE_AGENT_SOURCE).toContain('等待上传')
    expect(PAGE_AGENT_SOURCE).toContain('上传失败')

    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    expect(up).toContain('waitAllUploadsDone')
    expect(up).toContain('cp.settled')
    // 2026-12-05 用户要求：表单填完就投稿，**不等上传完成**。
    // 所以流程里不再有独立的「等待上传完成」步骤，等传完挪到点完投稿之后
    // （点完必须守着页面等 B站 自动提交落地，关页会取消自动投稿）。
    expect(up).not.toContain('await this.waitCardUploaded(nth)')
    expect(up).not.toContain("await this.step('等待上传完成'")
    // 点完投稿不等上传、不等落地，直接回去填下一个视频的表单（用户要求）
    expect(up).not.toContain('waitPostSubmitDone')
    // 进度必须打进日志（含卡片状态 / 百分比），不能只有计数
    expect(up).toContain('仍在处理')
  })

  it('表单填完就投稿（不等上传完成），点完直接回去填下一个视频', () => {
    // 2026-12-05 用户要求：「不需要等上传完成再投稿，表单填完就行」
    // 「点击投稿后就能填下一个的表单了」——点完不等上传、不等落地、不换页。
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    const fn = up.slice(up.indexOf('private async submitStrict'), up.indexOf('private async confirmSubmitted'))
    // 先找按钮直接点（提前投稿），按钮不可点才退回「等上传完成再点」
    expect(fn).toContain("this.onLog('准备投稿（不等上传完成，表单填完就投）...')")
    expect(fn).toContain('上传未完成也先点「立即投稿」')
    expect(fn).toContain('waitUploadComplete()')
    // 点完之后：不等上传、不等落地
    expect(fn).not.toContain('waitPostSubmitDone()')
    // waitSubmissionLanded 只留给「等上传完成再点」的兜底路径
    expect(fn).toContain('waitSubmissionLanded()')
    // 「等待自动提交」是提交已被接受的第一信号
    expect(up).toContain('waitAuto')
    // 只有「按钮仍可见且可用」时才允许再点一次，避免重复提交
    expect(fn).toContain('if (again.ok && again.enabled)')
    expect(up).toContain('uploadStatus')
    // 落地判据探针
    expect(PAGE_AGENT_SOURCE).toContain('submitLanded()')

    // 视口外的按钮真实坐标点在视口外等于没点，必须退回 element.click()
    expect(up).toContain('clickSubmit')
    expect(up).toContain("'clickSubmitButton'")
    expect(PAGE_AGENT_SOURCE).toContain('clickSubmitButton()')
    expect(PAGE_AGENT_SOURCE).toContain('inViewport')
  })

  it('视频上传走 file chooser 拦截（isTrusted），旧路径仅作兜底', () => {
    // 伪造 Event 的 isTrusted=false，B站 上传时灵时不灵；
    // 拦截 file chooser + backendNodeId 设置文件才是浏览器认可的用户选文件。
    const drv = readFileSync(resolve(__dirname, '../src/main/biliUploader/driver.ts'), 'utf-8')
    expect(drv).toContain('Page.setInterceptFileChooserDialog')
    expect(drv).toContain('Page.fileChooserOpened')
    expect(drv).toContain('backendNodeId')
    expect(drv).toContain('setVideoViaFileChooser')
    // 调用点必须在「封面 input 登记」那段之前（视频分支里 return，封面分支在后面）
    expect(drv.indexOf('await this.setVideoViaFileChooser(files)')).toBeGreaterThan(0)
    const coverBranch = drv.indexOf('以下只剩封面路径')
    expect(coverBranch).toBeGreaterThan(0)
    expect(drv.indexOf('await this.setVideoViaFileChooser(files)')).toBeLessThan(coverBranch)
  })

  it('封面/投稿按钮定位前必须滚进视口', () => {
    // 可见范围步骤会把页面滚到底部，封面在视口外时 rect.top 为负，
    // 真实鼠标点击会落到浏览器工具栏（2026-12-05 真实投稿：封面弹窗三次都没打开）。
    const src = PAGE_AGENT_SOURCE
    for (const fn of ['findCoverEntry', 'findSubmitButton']) {
      const start = src.indexOf(fn + '()')
      expect(start).toBeGreaterThan(0)
      const body = src.slice(start, start + 2600)
      expect(body).toContain('scrollIntoView')
    }
  })

  it('滚动定位统一用 behavior:instant（页面有 smooth 滚动，否则坐标会偏）', () => {
    expect(PAGE_AGENT_SOURCE).toContain("behavior: 'instant'")
  })

  it('封面两个比例各传各的：先切画布（点画布中心）再点唯一的上传入口', () => {
    // 2026-12-05 dump 出来的真实结构（scripts/probe-cover-layout.ts）：
    //   两块独立画布 div.active / div.inactive（.editor_4_3 / .editor_16_9），
    //   「上传封面」入口全弹窗只有一个，图片只进**当前 active** 的那块画布。
    // 以前不切画布就塞两次文件，两张都进了 4:3，16:9 一直空着
    // —— 用户三次反馈「封面没有传16:9」、点「完成」弹「确认同步」都是这个原因。
    expect(PAGE_AGENT_SOURCE).toContain('.editor_4_3')
    expect(PAGE_AGENT_SOURCE).toContain('.editor_16_9')
    expect(PAGE_AGENT_SOURCE).toContain('.cover-upload')

    const drv = readFileSync(resolve(__dirname, '../src/main/biliUploader/driver.ts'), 'utf-8')
    const slot = drv.slice(drv.indexOf('async setCoverSlot'), drv.indexOf('async setFileToInput'))
    expect(slot).toContain("'coverRatioPanel'")
    expect(slot).toContain("'findCoverUploadEntry'")
    // 切画布必须在点上传入口之前
    expect(slot.indexOf("'coverRatioPanel'")).toBeLessThan(slot.indexOf("'findCoverUploadEntry'"))
    // 激活只能点画布中心，点标题栏无效（实测 T1 成功 / T2 T3 T4 全失败）
    expect(slot).toContain('panel.canvas')
    expect(slot).toContain('已切到')
    // 旧的「每个比例一个上传按钮」的实现必须彻底消失
    expect(drv).not.toContain('findCoverUploadButton')
    expect(PAGE_AGENT_SOURCE).not.toContain('findCoverUploadButton')
    expect(PAGE_AGENT_SOURCE).not.toContain('coverSlotEmpty')
  })

  it('点「完成」被「16:9 未修改」拦下时，先手动编辑传第二张，最后才用同步兜底', () => {
    // 用户明确要求「你就老老实实传两个」，不许拿「同步」取巧当主路径。
    const up = readFileSync(resolve(__dirname, '../src/main/biliUploader/uploader.ts'), 'utf-8')
    expect(up).toContain("'findCoverNotModified'")
    expect(up).toContain('不同步，手动编辑')
    expect(up).toContain('确认同步')
    // 顺序：手动编辑在前，同步在后
    const manualAt = up.indexOf('nm.manual')
    const syncAt = up.indexOf('nm.sync')
    expect(manualAt).toBeGreaterThan(0)
    expect(syncAt).toBeGreaterThan(0)
    expect(manualAt).toBeLessThan(syncAt)

    // 两张封面各传一次，不许退化成「一张图填两个比例」
    const cover = up.slice(up.indexOf('const got43 = await this.fillCoverSlot'), up.indexOf('// 5. 等上传完成'))
    expect(cover).toContain("this.fillCoverSlot('43'")
    expect(cover).toContain("this.fillCoverSlot('169'")
    // 不许再出现「一张图同时填两个比例」的同步开关操作
    expect(up).not.toContain('enableCoverSync')
    expect(up).not.toContain('clickCoverSync')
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
