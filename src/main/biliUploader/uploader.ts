// uploader.ts - 投稿编排：一稿多P（第 1 个走上传区，其余走「添加视频」）+ 终检 + 失败即中止
//
// 批量策略（2026-12-05 用户第三次定调）：**所有视频进同一个稿件，作为分P，只投一次**。
//   - 「就在一个页面就行」      → 全程一个标签页
//   - 「一个一个投不需要删除」  → 程序不删卡片，只做数量断言
//   - 「不要独立稿件」          → 第 2 个起点「添加视频」加进当前稿件（分P）
//   之前「每个视频一个独立稿件」的做法已删除：那会投出 N 个稿件。
//
// 与旧方案（content script）的关键差异：
//   1. 等待全部在 Node 侧（driver.waitFor）→ 黑屏/最小化不误判超时
//   2. 点击全部是真实鼠标事件（Input.dispatchMouseEvent）→ 更像真人，风控友好
//   3. 文件直接走磁盘路径（DOM.setFileInputFiles）→ 不经 HTTP、不占内存
//   4. 封面用 ffmpeg 截帧 → 不依赖页面渲染管线；4:3 与 16:9 各传一张
//   5. **没有静默跳过**：每个表单步骤都读回 DOM 校验；终检不过 → 不投稿
//      （旧方案「可见范围匹配不到就 log 跳过」= 稿件可能意外公开，是最严重的隐患）

import { basename } from 'path'
import { Driver, type Logger, type Rect } from './driver'
import { captureCoverFrames, cleanupFrames, type FrameResult } from './frame'

export interface UploadTask {
  /** 磁盘绝对路径 */
  path: string
  /** 显示用文件名（默认取 basename） */
  name?: string
}

export interface UploadOptions {
  /** 可见范围，默认「仅自己可见」（隐私优先） */
  visibility?: string
  /** 创作声明目标值 */
  declaration?: string
  /** 提交前是否强制终检（默认 true，建议不要关） */
  strictVerify?: boolean
  /** 截图目录 */
  screenshotDir?: string
  /** 完成后是否关闭标签页 */
  closePageOnFinish?: boolean
}

export interface StepResult {
  step: string
  ok: boolean
  detail?: string
  error?: string
}

export interface TaskResult {
  path: string
  name: string
  title: string
  ok: boolean
  submitted: boolean
  steps: StepResult[]
  error?: string
  screenshots: string[]
}

export interface BatchResult {
  ok: boolean
  total: number
  succeeded: number
  failed: number
  results: TaskResult[]
}

/** 时间参数（毫秒）。B站改版或网络变化时调这里 */
export const TIMEOUTS = {
  pageReady: 30000,        // 投稿页就绪
  formReady: 600000,       // 表单出现（上传可能很慢）
  titleSet: 5000,
  declarationOpen: 8000,
  declarationApply: 6000,
  visibilityApply: 5000,
  settingsExpand: 6000,    // 展开「更多设置」折叠区
  coverDialog: 20000,
  coverInput: 10000,
  coverUploaded: 20000,
  coverConfirm: 20000,
  coverDialogClose: 8000,
  cardAppear: 120000,
  uploadComplete: 1800000, // 等视频传完（大文件可能几十分钟）
  submitBtnReady: 60000,   // 等「立即投稿」可用（上传+封面处理完）
  submitVerify: 20000,     // 点完投稿后等确认信号
  captcha: 600000,         // 风控验证码：等人工完成，最长 10 分钟
}

/** 从文件名解析投稿标题：保留日期并前置（与旧方案 title.js 一致） */
export function parseTitle(fileName: string): string {
  const name = fileName.replace(/\.mp4$/i, '')
  const dateMatch = name.match(/(\d{4})[-_](\d{2})[-_](\d{2})/)
  const title = cleanTitle(fileName)
  if (dateMatch && title !== name) {
    return `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]} ${title}`
  }
  return title
}

export function cleanTitle(fileName: string): string {
  const name = fileName.replace(/\.mp4$/i, '')
  const title = name
    .replace(/^(?:\d{4}[-_]\d{2}[-_]\d{2})\s*[_\s]*/, '')
    .replace(/(?:\s*_*\s*合并版)+$/g, '')
    .replace(/(?:\s*_?\s*\d{4}[-_]\d{2}[-_]\d{2})$/, '')
    .trim()
  return title || name
}

const DECLARATION_TARGETS = ['内容无需标注', '无需标注', '不添加创作声明', '内容无需添加声明']
const VISIBILITY_OPTIONS = ['公开可见', '仅自己可见', '仅互关可见']

export class BiliUploader {
  /** 当前视频所在的投稿页（全程只有这一个页面） */
  private d: Driver
  private readonly onLog: Logger
  private readonly opts: Required<Pick<UploadOptions, 'visibility' | 'strictVerify'>> & UploadOptions
  /** 本批次已成功投稿的路径（重跑时跳过，防重复投稿触发风控） */
  private static submitted = new Set<string>()

  constructor(driver: Driver, opts: UploadOptions, onLog: Logger) {
    this.d = driver
    this.onLog = onLog
    this.opts = {
      visibility: opts.visibility || '仅自己可见',
      strictVerify: opts.strictVerify !== false,
      ...opts,
    }
  }

  /**
   * 批量投稿：**同一个稿件，多个 P**。全程只用一个投稿页。
   *
   * 2026-12-05 用户定调（第三次修正方向）：
   *   - 「就在一个页面就行」          → 全程一个标签页，不换页、不关页
   *   - 「为什么有删除啊，一个一个投不需要删除」 → 程序不删卡片，只断言
   *   - 「不要独立稿件」「投稿完一个视频后面不是可以添加视频吗」
   *                                 → 不要再投成 N 个独立稿件，要用「添加视频」把
   *                                   后续视频加进同一个稿件（分P），最后只投一次
   *
   * 实测（scripts/probe-add-video.ts）：点任务列表右上角的「添加视频」会直接弹文件选择框，
   * 塞完文件后卡片数 +1（bili-v1 / bili-v2 两张卡），主标题仍只有一个
   * —— 确认为「同一稿件多 P」。
   *
   * 重复卡片的根因（封面上传时对主视频 input 补派发 change）已经修掉，
   * 所以现在一张卡片 = 一个 P，正是想要的状态。
   */
  async runBatch(tasks: UploadTask[]): Promise<BatchResult> {
    // 这个集合是**本批次**去重用的，每次开头必须清空。
    // 不清会跨批次累积：用户重试用同一批视频时会被静默跳过，日志只剩「已投稿，跳过」，
    // 看起来像根本没跑（2026-12-05 实测踩坑）。
    BiliUploader.submitted.clear()

    const results: TaskResult[] = tasks.map((task) => {
      const name = task.name || basename(task.path)
      return {
        path: task.path,
        name,
        title: parseTitle(name),
        ok: false,
        submitted: false,
        steps: [],
        screenshots: [],
      }
    })

    if (!results.length) {
      return { ok: true, total: 0, succeeded: 0, failed: 0, results }
    }

    this.onLog('')
    this.onLog(`===== 本次 ${tasks.length} 个视频 → 同一个稿件（${tasks.length} 个 P）=====`)

    try {
      await this.buildSingleSubmission(tasks, results)
      for (let i = 0; i < results.length; i++) {
        results[i].ok = true
        results[i].submitted = true
        BiliUploader.submitted.add(tasks[i].path)
      }
      this.onLog(`《${results[0].title}》投稿完成（1 个稿件，${results.length} 个 P）`)
    } catch (err) {
      // 一稿多P 是原子操作：任何一个 P 没进去，整稿都不能投 —— 否则会投出一个
      // 内容不全的稿件。这里如实报错，页面上的卡片保持原样，交给用户决定。
      const msg = (err as Error).message
      this.onLog(`✗ 投稿失败（整稿未提交）: ${msg}`)
      for (const r of results) r.error = msg
      const failedIdx = results.findIndex((r) => r.steps.length > 0 && r.steps[r.steps.length - 1].ok === false)
      const shot = await this.d.screenshot(`fail-${failedIdx >= 0 ? failedIdx + 1 : 1}`, this.opts.screenshotDir)
      if (shot && failedIdx >= 0) results[failedIdx].screenshots.push(shot)
      try {
        const snap = await this.d.call('snapshot')
        this.onLog(`现场快照: ${JSON.stringify(snap).slice(0, 600)}`)
      } catch { /* 快照失败不影响结果 */ }
    }

    const succeeded = results.filter((r) => r.ok).length
    return {
      ok: succeeded === results.length,
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
      results,
    }
  }

  /**
   * 建一个稿件：第 1 个视频走上传区，第 2~N 个走「添加视频」，最后统一投稿。
   *
   * 顺序上把「标题 / 声明 / 可见范围 / 封面」放到所有 P 都加完之后：
   * 添加视频会让任务列表和表单重新渲染，先填表再添加容易被滚走或覆盖。
   */
  private async buildSingleSubmission(tasks: UploadTask[], results: TaskResult[]): Promise<void> {
    const first = tasks[0]
    const r0 = results[0]

    // Step 1: 上传第 1 个视频（稿件的主视频）
    await this.step('上传文件', r0, async () => {
      await this.d.ensureAgent()
      // 风控验证码会整页接管，先等人工过验证，否则后面全是超时误报
      await this.waitRiskCaptchaCleared('上传前')
      // 必须在设置文件之前处理草稿询问框，否则会上传出「旧草稿 + 本次」两个视频
      await this.dismissDraftRecovery()
      // 开跑前页面必须是 0 卡片：只要有一张残留卡片，投出去就会多一个 P。
      // 这里只做**断言**，不替用户删东西。
      await this.assertCardCount(0, '上传前')
      const input = await this.d.waitForOrThrow(
        async () => {
          const r = await this.d.call<{ ok: boolean; primary?: boolean; selector?: string }>('findVideoInput', true)
          return r.ok && r.primary ? r : null
        },
        { timeoutMs: TIMEOUTS.pageReady, intervalMs: 400, timeoutMessage: '未找到主上传入口 .bcc-upload-wrapper' }
      )
      this.onLog(`找到上传入口: ${input.selector}`)
      await this.d.setFileToInput([first.path], 'video')
      this.onLog('文件已交给浏览器（走磁盘路径，未进内存）')
    })

    // Step 2: 等表单（主视频卡片渲染出来）
    await this.step('等待表单', r0, async () => {
      await this.d.waitForOrThrow(
        async () => {
          const r = await this.d.call<{ ok: boolean }>('findTitleInput')
          return r.ok ? r : null
        },
        { timeoutMs: TIMEOUTS.formReady, intervalMs: 500, timeoutMessage: '等待投稿表单超时（600s）' }
      )
      this.onLog('表单已就绪')
      await this.assertCardCount(1, '上传第 1 个视频后')
    })

    // Step 3: 表单**提前填**（趁第 1 个视频还在上传）
    //
    // 2026-12-05 用户反馈：「投稿后你没有帮我完成表单啊」—— 旧顺序是等所有 P 都传完才填表，
    // 483MB + 1GB 的视频要传十几分钟，这期间表单一直是空的，看着像没干活。
    // 现在第 1 个视频的表单一出现就把标题 / 声明 / 可见范围 / 封面全部填好。
    // 「添加视频」重渲染可能把表单冲掉，所以 Step 6 会**复核 + 补填**。
    await this.step('填写标题', r0, async () => {
      await this.setTitleStrict(r0.title)
    })

    await this.step('创作声明', r0, async () => {
      await this.setDeclarationStrict()
    })

    await this.step('可见范围', r0, async () => {
      await this.setVisibilityStrict()
    })

    let frames: FrameResult | null = null
    await this.step('设置封面', r0, async () => {
      frames = await this.setCoverStrict(first.path, r0.name)
    })

    // Step 4: 第 2~N 个视频：同一个稿件里「添加视频」逐个加 P（只等卡片出现，不等传完）
    for (let i = 1; i < tasks.length; i++) {
      const res = results[i]
      this.onLog('')
      this.onLog(`----- 往同一个稿件里加第 ${i + 1}/${tasks.length} 个 P: ${res.name} -----`)
      await this.step('添加分P', res, async () => {
        await this.addPart(tasks[i].path, i + 1, tasks.length)
      })
    }

    // Step 5: 等所有 P 都传完（B站 分P 是串行上传的，后面的会一直「等待上传」）
    await this.step('等待上传完成', r0, async () => {
      await this.waitAllUploadsDone('投稿前')
    })

    // Step 6: 表单复核 + 补填（「添加视频」重渲染可能把前面填的东西冲掉）
    await this.step('表单复核', r0, async () => {
      frames = await this.ensureFormFilled(r0.title, first.path, r0.name, frames)
    })

    // Step 7: 终检 —— 卡片数必须正好等于视频数
    await this.step('终检', r0, async () => {
      await this.assertCardCount(tasks.length, '投稿前')
      await this.verifyBeforeSubmit(r0.title, tasks.length)
    })

    // Step 8: 投稿（一次，投出 1 个稿件 N 个 P）
    await this.step('投稿', r0, async () => {
      await this.submitStrict()
    })

    cleanupFrames(frames?.ratio43, frames?.ratio169)
  }

  /**
   * 加完所有 P 之后复核表单，缺哪项补哪项。
   *
   * 「添加视频」会重渲染任务列表和表单，标题 / 声明 / 可见范围 / 封面都可能被清掉
   * （2026-12-05 之前就是因为这个才把填表放到最后）。现在改成提前填 + 事后复核，
   * 既让用户马上看到表单被填好，又不会因为重渲染漏项。
   */
  private async ensureFormFilled(
    expectedTitle: string,
    videoPath: string,
    name: string,
    frames: FrameResult | null
  ): Promise<FrameResult | null> {
    let out = frames

    const t = await this.d.call<{ ok: boolean; value: string }>('readTitle')
    if (!t.ok || t.value.trim() !== expectedTitle.trim()) {
      this.onLog(`表单复核：标题被重置（当前「${t.value || '(空)'}」）→ 重新填写`)
      await this.setTitleStrict(expectedTitle)
    }

    const decl = await this.d.call<{ ok: boolean; value: string }>('readDeclaration')
    if (!decl.ok) {
      this.onLog(`表单复核：创作声明被重置（当前「${decl.value || '(空)'}」）→ 重新设置`)
      await this.setDeclarationStrict()
    }

    const vis = await this.d.call<{ ok: boolean; active?: boolean }>('findVisibility', this.opts.visibility)
    if (!vis.ok || !vis.active) {
      this.onLog('表单复核：可见范围被重置 → 重新设置')
      await this.setVisibilityStrict()
    }

    const cov = await this.d.call<{ ok: boolean; hasImage?: boolean; placeholder?: boolean; reason?: string }>('coverFormState')
    if (cov.ok && !cov.hasImage) {
      this.onLog('表单复核：封面被清空 → 重新上传封面')
      if (out) cleanupFrames(out.ratio43, out.ratio169)
      out = await this.setCoverStrict(videoPath, name)
    } else if (!cov.ok) {
      this.onLog(`表单复核：封面状态查不到（${cov.reason || '未知'}），跳过封面复核`)
    } else {
      this.onLog('表单复核：标题 / 声明 / 可见范围 / 封面都还在')
    }

    return out
  }

  /**
   * 把第 n 个视频作为分P 加进当前稿件：点「添加视频」→ 拦 file chooser → 塞文件 → 等卡片数 +1。
   *
   * 「添加视频」是任务列表右上角的 .task-list-content-btn，点它**直接弹文件选择框**
   * （2026-12-05 实测）；不要点「添加分P」，那个只改文案、不展开上传区。
   */
  private async addPart(path: string, nth: number, total: number): Promise<void> {
    const before = await this.d.call<{ count: number }>('countTaskCards')
    // 表单刚出来时任务列表还在渲染，等一下再点「添加视频」，否则临时 input 会被 Vue 换掉
    await this.d.sleep(800)
    this.onLog(`点「添加视频」，把第 ${nth}/${total} 个视频加进同一个稿件`)
    await this.d.setFileViaAddVideo([path])

    const after = await this.d.waitForOrThrow(
      async () => {
        const c = await this.d.call<{ count: number; texts: string[] }>('countTaskCards')
        return c.count >= before.count + 1 ? c : null
      },
      {
        timeoutMs: TIMEOUTS.cardAppear,
        intervalMs: 500,
        timeoutMessage: `第 ${nth} 个 P 的卡片没有出现（仍是 ${before.count} 张）`,
      }
    )
    this.onLog(`第 ${nth} 个 P 的卡片已出现（当前 ${after.count} 张: ${after.texts.join(' / ')}）`)
    // 不在这里等它传完：B站 分P 是串行上传的，第 2 个 P 加进去后一直「等待上传」，
    // 要等第 1 个传完才开始。统一放到所有 P 都加完之后的「等待上传完成」一步，
    // 这样表单能先填好，用户不用盯着空表单干等十几分钟。
  }

  /**
   * B站 风控验证码：整页验证或弹层验证。
   *
   * 实测（2026-12-05 12:40）：短时间内反复打开投稿页 + 反复上传，
   * B站 会把 <body> 加上 risk-captcha-adapt-pc，整页变成验证码，
   * 此时所有 DOM 探针都拿不到投稿表单 —— 硬跑下去只会等 600s 超时然后报「未找到主上传入口」，
   * 用户完全不知道该干什么。
   *
   * 处理方式：把窗口拉到前台，明确提示「请在浏览器窗口里完成验证」，
   * 然后轮询等它消失（最长 10 分钟）。这是唯一需要人工介入的环节。
   */
  private async waitRiskCaptchaCleared(stage: string): Promise<void> {
    const cap = await this.d.call<{ ok: boolean; kind?: string }>('findRiskCaptcha')
    if (!cap.ok) return

    this.onLog(`⚠ 检测到 B站 风控验证码（${cap.kind || '未知'}，阶段: ${stage}）`)
    this.onLog('   已把浏览器窗口切到前台 —— 请在窗口里完成验证，程序会自动继续（最长等 10 分钟）')
    await this.d.bringToFront()

    let lastNotice = Date.now()
    const cleared = await this.d.waitFor(
      async () => {
        const c = await this.d.call<{ ok: boolean }>('findRiskCaptcha')
        if (!c.ok) return { ok: true }
        if (Date.now() - lastNotice > 60000) {
          lastNotice = Date.now()
          this.onLog('   仍在等待验证码完成...')
        }
        return null
      },
      { timeoutMs: TIMEOUTS.captcha, intervalMs: 2000 }
    )
    if (!cleared) {
      throw new Error('等待人工完成 B站 风控验证码超时（10 分钟），本次已中止。请重新发起投稿')
    }
    // 验证通过后页面通常会重新加载，给表单一点时间
    this.onLog('验证码已通过，继续投稿')
    await this.d.sleep(1500)
  }

  // ===================== 各步骤的严格实现 =====================

  /** 填标题并读回校验，不一致则重填，仍不一致即失败（不允许空标题） */
  private async setTitleStrict(title: string): Promise<void> {
    this.onLog(`填写标题: ${title}`)
    const found = await this.d.call<{ ok: boolean; precise?: boolean }>('findTitleInput')
    if (!found.ok) throw new Error('未找到标题输入框（旧方案会静默跳过，导致空标题）')

    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await this.d.call<{ ok: boolean; value: string; reason?: string }>('setTitle', title)
      if (!r.ok) throw new Error(r.reason || '写入标题失败')
      if (r.value.trim() === title.trim()) {
        this.onLog(`标题已填写并校验通过${found.precise ? '' : '（模糊匹配）'}`)
        return
      }
      this.onLog(`标题未生效（第 ${attempt} 次），当前值: ${r.value || '(空)'}，重试...`)
      await this.d.sleep(400)
    }
    throw new Error(`标题三次填写均未生效（期望「${title}」）`)
  }

  /** 创作声明：打开下拉 → 点选项 → 读回校验。不允许跳过 */
  private async setDeclarationStrict(): Promise<void> {
    this.onLog('设置创作声明...')
    const label = await this.d.call<{ ok: boolean }>('findDeclarationLabel')
    if (!label.ok) throw new Error('未找到「创作声明」标签（B站改版？需更新选择器）')

    const already = await this.d.call<{ ok: boolean; value: string }>('readDeclaration')
    if (already.ok) {
      this.onLog(`创作声明已是目标状态（${already.value}）`)
      return
    }

    const { openers } = await this.d.call<{ openers: Array<{ tag: string; c: Rect }> }>('declarationOpeners')
    if (!openers.length) throw new Error('未找到创作声明下拉触发区域')

    const deadline = Date.now() + TIMEOUTS.declarationOpen
    for (const opener of openers) {
      if (Date.now() > deadline) break
      this.onLog(`尝试打开下拉: ${opener.tag}`)
      await this.d.clickAt(opener.c, { delayMs: 50 })

      const opt = await this.d.waitFor(
        async () => {
          const r = await this.d.call<{ ok: boolean; c?: Rect; text?: string; h?: number }>('findDeclarationOption')
          return r.ok ? r : null
        },
        { timeoutMs: 1500, intervalMs: 150 }
      )
      if (!opt) continue

      this.onLog(`命中选项「${opt.text}」（高度 ${opt.h ?? '?'}px）`)
      // 用 DOM 事件序列而不是真实鼠标点击：bcc-select 的下拉靠 CSS 过渡展开，
      // 页面在后台时 rAF 暂停 → 选项高度恒为 0，真实坐标点击会落空。
      // DOM 序列直接派发到 li 上，Vue 监听器照样收到，不依赖布局。
      const picked = await this.d.call<{ ok: boolean; text?: string; reason?: string }>('clickDeclarationOption')
      if (!picked.ok) {
        this.onLog(`选项点击失败: ${picked.reason || '未知'}`)
        continue
      }

      // 校验：以「显示区读回目标值」为唯一成功信号。
      // 绝不能用 findDeclarationOption() 是否命中来判断菜单是否收起 ——
      // bcc-select 的选项常驻 DOM，上一轮为了兼容 h=0 放宽了命中条件，
      // 结果菜单收起后选项照样命中，导致「值已经设好却连点三次都判失败」
      // （2026-12-05 11:09 真实投稿截图：显示"内容无需标注"、菜单已收起，流程却报错）。
      const applied = await this.d.waitFor(
        async () => {
          const r = await this.d.call<{ ok: boolean; value: string }>('readDeclaration')
          return r.ok ? r : null
        },
        { timeoutMs: 2500, intervalMs: 150 }
      )
      if (applied) {
        this.onLog(`创作声明已设置并校验: ${applied.value}`)
        return
      }
      this.onLog('点击后未生效，尝试下一个触发区域')
    }

    const final = await this.d.call<{ ok: boolean; value: string }>('readDeclaration')
    throw new Error(
      `创作声明设置失败（读回 ok=${final.ok}, 值: ${final.value || '(空)'}）。` +
      '旧方案此时会静默跳过，但该项已是必填，跳过会导致投稿失败或声明错误'
    )
  }

  /**
   * 关闭「本地浏览器存在 N 个未提交的视频」询问框，选「不用了」。
   * 不处理会导致：旧草稿与本次上传并存（投稿变多分P）+ 弹框挡住上传。
   */
  private async dismissDraftRecovery(): Promise<void> {
    // 弹框渲染比上传入口晚，就绪后立刻查经常查不到（2026-12-05 12:05 实测：
    // 没打印这一行 → 三次失败留下的 3 个草稿分P 全被一起投出去了）。
    // 所以这里轮询几轮，宁可多等 1.6s。
    for (let round = 1; round <= 3; round++) {
      const dlg = await this.d.call<{ ok: boolean; present?: boolean; reason?: string; text?: string; c?: Rect }>('findDraftResumeDialog')
      if (dlg.present) {
        if (!dlg.ok) {
          this.onLog(`检测到草稿恢复提示，但无法点击「不用了」（${dlg.reason || '未知'}）`)
          return
        }
        this.onLog(`检测到上次未提交的草稿，选择「${dlg.text}」从干净页面开始`)
        await this.d.clickAt(dlg.c, { delayMs: 60 })
        await this.d.waitFor(
          async () => {
            const r = await this.d.call<{ present: boolean }>('findDraftResumeDialog')
            return r.present ? null : r
          },
          { timeoutMs: 5000, intervalMs: 250 }
        )
        this.onLog('草稿提示已关闭')
        return
      }
      if (round < 3) await this.d.sleep(800)
    }
  }

  /**
   * 只读断言：页面上的视频卡片数必须**正好等于**期望值。
   *
   * 为什么不删卡片：2026-12-05 用户明确要求「一个一个投不需要删除」，
   * 程序不替用户删东西 —— 重复卡片的真正根因（封面上传时对主视频 input
   * 补派发 change）已经修掉，现在卡片数只可能是「本次加了几个 P」。
   * 数量不对就中止并说清楚，绝不把错的东西投出去。
   */
  private async assertCardCount(expected: number, stage: string): Promise<void> {
    const cards = await this.d.call<{ count: number; texts: string[] }>('countTaskCards')
    if (cards.count === expected) return
    throw new Error(
      `${stage}：页面有 ${cards.count} 个视频卡片（${cards.texts.join(' / ')}），期望 ${expected} 个。` +
        '已中止。请把「发布视频」页面上多余的卡片关掉（×）后重跑。'
    )
  }

  /**
   * 等某一张卡片（第 nth 个 P）显示「上传完成」。
   * 一稿多P 时只要有 P 没传完，B站 就不让提交（按钮保持禁用 / 弹提示）。
   */
  /**
   * 等所有 P 都不处在「上传中 / 等待上传 / 失败」状态。
   *
   * 为什么不能只看「上传完成」四个字：真机大文件（507MB）上传时卡片写的是
   * 「上传中 xx%」，只数完成数会让日志剩下一个 0/2 的干数字，看不出还在不在干活
   * （2026-12-05 用户实测就是这么卡住的 —— 其实只是还在传，没停）。
   * 这里按状态判定（settled = 没有在传、没有排队、没有失败），标签文案变了也不会误判，
   * 并且每 15s 把每张卡的进度打进日志。
   */
  private async waitAllUploadsDone(label: string): Promise<void> {
    let lastNotice = Date.now()
    const st = await this.d.waitFor(
      async () => {
        const cp = await this.d.call<{
          total: number
          done: number
          uploading: number
          waiting: number
          failed: number
          settled: boolean
          detail: Array<{ state: string; pct: string; text: string }>
        }>('allCardsUploaded')
        if (cp.failed > 0) {
          const bad = cp.detail.filter((d) => d.state === 'failed').map((d) => d.text)
          throw new Error(`有视频上传失败：${bad.join(' / ')}`)
        }
        if (cp.settled) return cp
        if (Date.now() - lastNotice > 15000) {
          lastNotice = Date.now()
          // 卡片本身不一定带百分比，全局的「已上传 xx%」在页面别处，一起打出来更直观
          const us = await this.d.call<{ progress: string }>('uploadStatus').catch(() => null)
          const line = cp.detail
            .map((d) => {
              const tag =
                d.state === 'uploading' ? `上传中${d.pct ? ' ' + d.pct : ''}`
                  : d.state === 'waiting' ? '排队等待上传'
                    : d.state === 'done' ? '已传完'
                      : '处理中'
              return `${(d.text || '').split(' ')[0]}：${tag}`
            })
            .join(' | ')
          this.onLog(`   ${label} 仍在处理${us?.progress ? '（' + us.progress + '）' : ''} —— ${line}`)
        }
        return null
      },
      { timeoutMs: TIMEOUTS.uploadComplete, intervalMs: 1500 }
    )
    if (!st) throw new Error(`${label} 上传超时（${TIMEOUTS.uploadComplete / 60000} 分钟），已中止`)
  }

  /** 新加了一个 P：等它（以及先前那些）都传完 */
  private async waitCardUploaded(nth: number): Promise<void> {
    await this.waitAllUploadsDone(`第 ${nth} 个 P`)
    this.onLog(`第 ${nth} 个 P 已上传完成`)
  }

  /**
   * 展开「更多设置」折叠区。
   * B站 新版投稿页把「可见范围 / 定时发布 / 水印」全收进 div.setting，默认 display:none。
   * 不展开时 querySelector 能拿到节点但 rect 是 0x0，真实点击必然报「点击目标不可见」。
   */
  private async expandMoreSettings(): Promise<void> {
    const state = await this.d.call<{ ok: boolean; expanded?: boolean; reason?: string }>('findMoreSettingsToggle')
    if (!state.ok) throw new Error(state.reason || '未找到「更多设置」展开按钮')
    if (state.expanded) return

    this.onLog('展开「更多设置」...')
    const clicked = await this.d.call<{ ok: boolean; expanded?: boolean; reason?: string }>('clickMoreSettingsToggle')
    if (!clicked.ok) throw new Error(clicked.reason || '「更多设置」点击失败')

    const ok = await this.d.waitFor(
      async () => {
        const r = await this.d.call<{ ok: boolean; expanded?: boolean }>('findMoreSettingsToggle')
        return r.ok && r.expanded ? r : null
      },
      { timeoutMs: TIMEOUTS.settingsExpand, intervalMs: 250 }
    )
    if (!ok) throw new Error('「更多设置」展开失败，可见范围无法操作')
    this.onLog('「更多设置」已展开')
  }

  /** 可见范围：展开更多设置 → 点容器 → 读回 active 状态。失败即中止（隐私相关，绝不静默跳过） */
  private async setVisibilityStrict(): Promise<void> {
    const text = this.opts.visibility
    this.onLog(`设置可见范围为「${text}」...`)

    await this.expandMoreSettings()

    const before = await this.d.call<{ ok: boolean; active?: boolean; hidden?: boolean; reason?: string; c?: Rect }>('findVisibility', text)
    if (!before.ok) {
      throw new Error(
        `未找到可见范围「${text}」${before.hidden ? '（区域仍在折叠状态）' : ''}。可选值: ${VISIBILITY_OPTIONS.join(' / ')}。` +
        '旧方案此时会静默跳过 —— 稿件可能意外变为「公开可见」，因此这里必须中止'
      )
    }
    if (before.active) {
      this.onLog(`可见范围已是「${text}」`)
      return
    }

    // 用 DOM 事件序列而不是真实坐标点击：可见范围在页面底部，展开「更多设置」后
    // 页面高度变化会让坐标偏移几十像素，真实点击时灵时不灵（2026-12-05 实测）。
    const clicked = await this.d.call<{ ok: boolean; hidden?: boolean; reason?: string }>('clickVisibility', text)
    if (!clicked.ok) throw new Error(clicked.reason || `点击可见范围「${text}」失败`)

    const ok = await this.d.waitFor(
      async () => {
        const r = await this.d.call<{ ok: boolean; active?: boolean }>('findVisibility', text)
        return r.ok && r.active ? r : null
      },
      { timeoutMs: TIMEOUTS.visibilityApply, intervalMs: 200 }
    )
    if (!ok) throw new Error(`可见范围点击后未生效（期望「${text}」）`)
    this.onLog(`可见范围已设置为「${text}」并校验通过`)
  }

  /** 封面：ffmpeg 截帧 → 打开编辑器 → 两个比例都注入 → 等预览 → 点完成 */
  private async setCoverStrict(videoPath: string, name: string): Promise<FrameResult> {
    this.onLog('设置封面...')

    // 1. Node 侧截帧（不依赖页面可见性）
    const frames = await captureCoverFrames(videoPath)
    this.onLog(`ffmpeg 截帧完成（${frames.atSeconds.toFixed(1)}s 处，4:3 + 16:9）`)

    // 2. 打开封面编辑器
    const entry = await this.d.call<{ ok: boolean; label?: string; c?: Rect }>('findCoverEntry')
    if (!entry.ok) throw new Error('未找到封面入口按钮')

    let dialogOpen = false
    for (let attempt = 1; attempt <= 3 && !dialogOpen; attempt++) {
      if (attempt > 1) this.onLog(`封面弹窗未出现，重试(${attempt}/3)...`)
      // 上一步「可见范围」会把页面滚到底部，封面跑出视口 → 坐标变负数、点击落到工具栏。
      // 所以点击前重新取一次坐标（探针里已先滚回视口），并等滚动落定。
      await this.d.sleep(300)
      const fresh = await this.d.call<{ ok: boolean; c?: Rect; inViewport?: boolean }>('findCoverEntry')
      if (!fresh.ok) throw new Error('封面入口按钮在重试时消失')
      await this.d.clickAt(fresh.c, { delayMs: 60 })
      dialogOpen = await this.d.waitFor(
        async () => {
          const s = await this.d.call<{ open: boolean }>('coverDialogState')
          return s.open ? s : null
        },
        { timeoutMs: TIMEOUTS.coverDialog, intervalMs: 300 }
      ) !== null
    }
    if (!dialogOpen) throw new Error('封面弹窗三次尝试后仍未出现')
    this.onLog(`封面弹窗已打开（入口: ${entry.label}）`)

    // 3. 等两块比例画布都渲染出来（4:3 = 首页推荐，16:9 = 个人空间）
    await this.d.waitForOrThrow(
      async () => {
        const a = await this.d.call<{ ok: boolean }>('coverRatioPanel', '43')
        const b = await this.d.call<{ ok: boolean }>('coverRatioPanel', '169')
        return a.ok && b.ok ? { ok: true } : null
      },
      { timeoutMs: TIMEOUTS.coverInput, intervalMs: 300, timeoutMessage: '未找到 4:3 / 16:9 两块封面画布' }
    )
    this.onLog('4:3 与 16:9 两块封面画布都在')

    // 4. 老老实实传两张：先切到 4:3 画布传 4:3 的图，再切到 16:9 画布传 16:9 的图。
    //
    // 关键点（2026-12-05 dump 出来的真实结构）：两块画布靠 div.active / div.inactive 区分，
    // 「上传封面」入口全弹窗只有一个，图片只进**当前 active 的那块画布**。
    // 以前只塞两次文件、不切画布，两张都进了 4:3，16:9 一直空着
    // —— 用户三次反馈「封面没有传16:9」、点「完成」弹「确认同步」都是这个原因。
    const got43 = await this.fillCoverSlot('43', frames.ratio43)
    const got169 = await this.fillCoverSlot('169', frames.ratio169)
    if (!got169) this.onLog('⚠ 16:9 画布仍为空（两张封面没能各传各的）')
    if (got43 && got169) this.onLog('两张封面已分别填进 4:3 与 16:9 画布')

    // 5. 等上传完成（预览图出现）
    const uploaded = await this.d.waitFor(
      async () => {
        const r = await this.d.call<{ done: boolean; how?: string; reason?: string }>('coverUploaded')
        return r.done ? r : null
      },
      { timeoutMs: TIMEOUTS.coverUploaded, intervalMs: 400 }
    )
    if (!uploaded) {
      const cur = await this.d.call<{ reason?: string }>('coverUploaded')
      throw new Error(`封面上传未完成（${cur.reason || '未知'}）`)
    }
    this.onLog(`封面上传完成（预览方式: ${uploaded.how}）`)
    const pv = await this.d.call<{ ok: boolean; count: number }>('coverPreviewCount')
    this.onLog(`封面预览区已出图 ${pv.count ?? '?'} 处`)

    // 6. 点「完成」并确认弹窗关闭
    //
    // 如果 16:9 没被 B站 认作「手动改过」，点完成会被拦下并弹：
    //   「检测到个人空间封面（16:9）未修改 ……［不同步，手动编辑］［确认同步］」
    // 处理顺序＝用户的要求「老老实实传两个」：
    //   先点「不同步，手动编辑」→ 切到 16:9 画布 → 把 16:9 的图再传一次；
    //   只有这一招也不行时，才退到 B站 自己的「确认同步」（并在日志里说清楚）。
    let triedManual = false
    const coverClosed = async (): Promise<boolean> =>
      (await this.d.waitFor(
        async () => {
          const s = await this.d.call<{ closed: boolean }>('coverDialogState')
          return s.closed ? s : null
        },
        { timeoutMs: TIMEOUTS.coverDialogClose, intervalMs: 250 }
      )) !== null

    for (let attempt = 1; attempt <= 3; attempt++) {
      const btn = await this.d.waitFor(
        async () => {
          const r = await this.d.call<{ ok: boolean; enabled: boolean; label?: string; c?: Rect }>('findCoverConfirm')
          return r.ok ? r : null
        },
        { timeoutMs: attempt === 1 ? TIMEOUTS.coverConfirm : 5000, intervalMs: 300 }
      )
      if (!btn) {
        if (attempt === 3) {
          const diag = await this.d.call<{ buttons?: string[]; footer?: string | null }>('findCoverConfirm')
          throw new Error(`未找到封面「完成」按钮。弹窗内按钮文案: ${JSON.stringify(diag.buttons || [])}`)
        }
        continue
      }
      if (!btn.enabled) {
        this.onLog('「完成」按钮暂不可用，等待中...')
        await this.d.sleep(800)
        continue
      }
      await this.d.clickAt(btn.c, { delayMs: 60 })
      if (await coverClosed()) {
        this.onLog(`封面已确认（按钮: ${btn.label}）`)
        return frames
      }

      const nm = await this.d.call<{ ok: boolean; present?: boolean; manual?: Rect; sync?: Rect; text?: string }>(
        'findCoverNotModified'
      )
      if (nm.present) {
        this.onLog(`封面「完成」被拦：${nm.text || '检测到封面未修改'}`)
        if (!triedManual && nm.manual) {
          triedManual = true
          this.onLog('走「不同步，手动编辑」→ 单独把 16:9 的图再传一次')
          await this.d.clickAt(nm.manual, { delayMs: 60 })
          await this.d.sleep(1500)
          const again = await this.fillCoverSlot('169', frames.ratio169)
          this.onLog(again ? '16:9 已单独再传一次，重新点「完成」' : '16:9 手动编辑后仍未传上')
          continue
        }
        if (nm.sync) {
          this.onLog('⚠ 16:9 仍被判定「未修改」→ 接受 B站 的「确认同步」（这一张 16:9 与 4:3 同图）')
          await this.d.clickAt(nm.sync, { delayMs: 60 })
          await this.d.sleep(1500)
          if (await coverClosed()) return frames
        }
      }
      this.onLog(`弹窗未关闭，第 ${attempt} 次点击「完成」...`)
    }

    throw new Error('封面「完成」点击后弹窗未关闭')
  }

  /**
   * 给某一个比例画布传一张图。
   *
   * driver.setCoverSlot 负责「点画布切成 active → 点唯一的上传入口 → 拦 chooser」，三步缺一不可。
   * 这里只负责发起与日志；「这个比例到底有没有算填写过」由点「完成」时的
   * 「未修改」确认框来判定（B站 会给空画布画默认封面，画布像素看不出来）。
   */
  private async fillCoverSlot(ratio: '43' | '169', file: string): Promise<boolean> {
    const label = ratio === '169' ? '16:9' : '4:3'
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        if (await this.d.setCoverSlot(file, ratio)) {
          this.onLog(`已上传 ${label} 封面: ${basename(file)}`)
          await this.d.sleep(1200)
          // 复核：传完之后目标比例必须仍是激活态，否则图片进了另一块画布
          const p = await this.d.call<{ ok: boolean; active?: boolean }>('coverRatioPanel', ratio)
          if (p.ok && p.active) {
            this.onLog(`${label} 画布已接收图片（仍为激活态）`)
            return true
          }
          this.onLog(`⚠ ${label} 传完后不是激活态，图片可能进了别的比例（第 ${attempt} 次）`)
        } else {
          this.onLog(`上传 ${label} 封面失败：点「上传封面」后没弹出文件选择框（第 ${attempt} 次）`)
        }
      } catch (err) {
        this.onLog(`上传 ${label} 封面异常: ${(err as Error).message}`)
      }
      await this.d.sleep(800)
    }

    if (ratio === '43') {
      // 4:3 兜底：直接写 .cover-upload 的 input —— 此刻激活的正是 4:3 画布，
      // 这个 input 就是刚才那个「上传封面」入口自己的 input。
      await this.d.call('findCoverInputs')
      await this.d.setFileToInput([file], 'cover', 0)
      this.onLog(`已上传 4:3 封面（写 input 兜底）: ${basename(file)}`)
      await this.d.sleep(1200)
      return true
    }
    return false
  }

  /**
   * 终检：投稿前把四项设置读回来核对。
   * 这是旧方案最大的缺口 —— 现在任何一项不符都不会投稿。
   */
  private async verifyBeforeSubmit(expectedTitle: string, expectedCards: number): Promise<void> {
    if (!this.opts.strictVerify) {
      this.onLog('终检已关闭（strictVerify=false），跳过')
      return
    }
    this.onLog('投稿前终检...')
    const problems: string[] = []

    // 卡片数必须等于期望值（一个视频一个稿件，期望恒为 1）。多了少了都不能投：
    // 多了会把同一视频投成多个，少了说明上传没生效。
    const cards = await this.d.call<{ count: number; texts: string[] }>('countTaskCards')
    if (cards.count !== expectedCards) {
      problems.push(`页面有 ${cards.count} 个视频卡片（${cards.texts.join(' / ')}），期望 ${expectedCards} 个`)
    }

    const t = await this.d.call<{ ok: boolean; value: string }>('readTitle')
    if (!t.ok || !t.value.trim()) {
      problems.push(`标题为空或未找到输入框`)
    } else if (t.value.trim() !== expectedTitle.trim()) {
      problems.push(`标题不符（期望「${expectedTitle}」，实际「${t.value}」）`)
    }

    const decl = await this.d.call<{ ok: boolean; value: string }>('readDeclaration')
    if (!decl.ok) problems.push(`创作声明不是目标值（当前: ${decl.value || '(空)'}）`)

    const vis = await this.d.call<{ ok: boolean; active?: boolean }>('findVisibility', this.opts.visibility)
    if (!vis.ok) problems.push(`未找到可见范围「${this.opts.visibility}」`)
    else if (!vis.active) problems.push(`可见范围「${this.opts.visibility}」未处于选中状态`)

    const errors = await this.d.call<{ ok: boolean; errors: string[] }>('readFormErrors')
    if (errors.ok) problems.push(`页面报错: ${errors.errors.join(' / ')}`)

    if (problems.length) {
      throw new Error(`终检未通过，已阻止投稿：\n  - ${problems.join('\n  - ')}`)
    }
    this.onLog(`终检通过（标题 / 声明 ${decl.value} / 可见范围 ${this.opts.visibility}）`)
  }

  /**
   * 等视频真正传完。
   *
   * 为什么必须先等：上传没完成时点「立即投稿」，B站 会进入
   * 「等待视频上传完成后自动提交，请关闭当前页面 取消自动投稿」的等待态 ——
   * 卡片区收起、按钮消失、页面布局全变，之后所有探针都会踩空
   * （2026-12-05 13:26 真实投稿就是这么挂的：23% 就点了投稿，然后报「点击目标不可见」）。
   * 而且这个状态下一旦离开页面，投稿会被**取消**，所以更不能提前导航/关窗口。
   */
  private async waitUploadComplete(): Promise<void> {
    this.onLog('等待视频上传完成...')
    // 一稿多P：必须所有 P 都传完才能点投稿，否则 B站 会进「等待自动提交」态，
    // 卡片区收起、按钮消失，后面所有探针都会踩空。
    await this.waitAllUploadsDone('投稿前')
    this.onLog('上传完成，可以投稿')
  }

  /** 点「立即投稿」：视口内用真实鼠标，视口外用元素级点击（坐标点在视口外等于没点） */
  private async clickSubmit(btn: { c?: Rect; inViewport?: boolean }): Promise<void> {
    if (btn.inViewport !== false && btn.c) {
      await this.d.clickAt(btn.c, { delayMs: 80 })
      this.onLog('已点击「立即投稿」')
      return
    }
    this.onLog('「立即投稿」不在视口内（固定底栏），改用元素级点击')
    const r = await this.d.call<{ ok: boolean; reason?: string }>('clickSubmitButton')
    if (!r.ok) throw new Error(r.reason || '点击「立即投稿」失败')
    this.onLog('已点击「立即投稿」（element.click）')
  }

  /**
   * 投稿：等上传完成 → 等按钮可用 → 点击 → 验证生效。
   *
   * 确认信号（任一即可）：
   *   waitAuto  页面出现「等待视频上传完成后自动提交」= 投稿请求已被接受
   *   submitting 出现「投稿中 / 正在提交」
   *   disabled  按钮变禁用
   *   gone      按钮连续 3 次不可见（页面已进入提交态/跳转）
   */
  private async submitStrict(): Promise<void> {
    // 点投稿是被风控盯得最紧的一步，最容易弹验证码
    await this.waitRiskCaptchaCleared('投稿前')
    this.onLog('准备投稿...')

    await this.waitUploadComplete()

    const btn = await this.d.waitFor(
      async () => {
        const r = await this.d.call<{ ok: boolean; enabled: boolean; c?: Rect; inViewport?: boolean }>('findSubmitButton')
        return r.ok && r.enabled ? r : null
      },
      { timeoutMs: TIMEOUTS.submitBtnReady, intervalMs: 1000 }
    )
    if (!btn) {
      const cur = await this.d.call<{ ok: boolean; enabled?: boolean; reason?: string }>('findSubmitButton')
      throw new Error(
        cur.ok
          ? `「立即投稿」按钮 ${TIMEOUTS.submitBtnReady / 1000}s 内始终禁用（上传或封面未完成）。旧方案此时只 warn 后继续，会造成假成功`
          : `未找到「立即投稿」按钮（${cur.reason || '未知'}）`
      )
    }

    await this.clickSubmit(btn)
    let confirmed = await this.confirmSubmitted()

    if (!confirmed) {
      // 唯一会再点一次的情况：按钮仍在且可用 —— 说明刚才那一下没落到按钮上。
      // 按钮已经消失/禁用就绝不能再点，那会把同一稿重复提交。
      const again = await this.d.call<{ ok: boolean; enabled: boolean; c?: Rect; inViewport?: boolean }>('findSubmitButton')
      if (again.ok && again.enabled) {
        this.onLog('未检测到提交信号，按钮仍可用 —— 再点一次')
        await this.clickSubmit(again)
        confirmed = await this.confirmSubmitted()
      }
    }

    if (confirmed) {
      this.onLog(`投稿已提交（信号: ${confirmed.how}）`)
      // 给提交请求一点落地时间，避免下一个视频紧接着导航把它打断
      await this.d.sleep(2000)
      return
    }

    const box = await this.d.call<{ ok: boolean; text: string }>('findMessageBox')
    if (box.ok) throw new Error(`出现二次确认弹窗（${box.text}），需人工确认。本次不视为已投稿`)
    throw new Error('点击「立即投稿」后没有拿到任何提交信号，不视为已投稿')
  }

  /** 等提交生效信号（见 submitStrict 的注释） */
  private async confirmSubmitted(): Promise<{ how: string } | null> {
    let goneStreak = 0
    return this.d.waitFor<{ how: string }>(
      async () => {
        const st = await this.d.call<{ waitAuto: boolean; submitting: boolean }>('uploadStatus')
        if (st.waitAuto) return { how: 'waitAuto' }
        if (st.submitting) return { how: 'submitting' }
        const b = await this.d.call<{ ok: boolean; enabled?: boolean }>('findSubmitButton')
        if (b.ok) {
          goneStreak = 0
          return b.enabled === false ? { how: 'disabled' } : null
        }
        // 按钮不可见可能是渲染间隙，要连续几次才算数
        goneStreak++
        return goneStreak >= 3 ? { how: 'gone' } : null
      },
      { timeoutMs: TIMEOUTS.submitVerify, intervalMs: 500 }
    )
  }

  // ===================== 步骤包装：记录结果 =====================
  private async step(name: string, res: TaskResult, fn: () => Promise<void>): Promise<void> {
    this.onLog(`--- ${name} ---`)
    try {
      await fn()
      res.steps.push({ step: name, ok: true })
    } catch (err) {
      const msg = (err as Error).message
      res.steps.push({ step: name, ok: false, error: msg })
      throw err
    }
  }

  /** 清空本批次已投稿记录（新一轮投稿时调用） */
  static resetSubmitted(): void {
    BiliUploader.submitted.clear()
  }

  static getSubmittedPaths(): string[] {
    return Array.from(BiliUploader.submitted)
  }
}
