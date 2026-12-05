// uploader.ts - 投稿编排：单视频 7 步流程 + 终检 + 失败即中止
//
// 批量策略（2026-12-05 用户定调）：**每个视频单独投一个稿件**。
//   不再把后续视频做成同一稿件的分P —— 分P 态下 B站 会把上传区隐藏成 0x0、
//   历史任务还会被延迟恢复，正是「一次上传变成 3 个 / 6 个重复视频」的温床。
//   现在每个视频都在全新的干净投稿页上走完整 7 步：一个视频 = 一个稿件 = 一张卡片。
//
// 与旧方案（content script）的关键差异：
//   1. 等待全部在 Node 侧（driver.waitFor）→ 黑屏/最小化不误判超时
//   2. 点击全部是真实鼠标事件（Input.dispatchMouseEvent）→ 更像真人，风控友好
//   3. 文件直接走磁盘路径（DOM.setFileInputFiles）→ 不经 HTTP、不占内存
//   4. 封面用 ffmpeg 截帧 → 不依赖页面渲染管线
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

/**
 * 打开一个**全新的干净投稿页**并返回它的 driver。
 *
 * 为什么必须是工厂而不是复用同一个页面：每个视频要单独成为一个稿件，
 * 而 B站 的投稿页在提交后会停留在「刚投完」的状态，继续往上传只会变成同一稿件的分P。
 * 实现方负责关掉上一条 CDP 连接（标签页由 openUploadPage 自己关）。
 */
export type PageFactory = () => Promise<Driver>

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
  submitBtnReady: 60000,   // 等「立即投稿」可用（上传+封面处理完）
  submitVerify: 10000,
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
  /** 当前视频所在的投稿页。第 2 个起会被 pageFactory 换成新页面，所以不是 readonly */
  private d: Driver
  private readonly onLog: Logger
  private readonly opts: Required<Pick<UploadOptions, 'visibility' | 'strictVerify'>> & UploadOptions
  /** 「每个视频单独一个稿件」所需的换页能力 */
  private readonly pageFactory?: PageFactory
  /** 本批次已成功投稿的路径（重跑时跳过，防重复投稿触发风控） */
  private static submitted = new Set<string>()

  constructor(driver: Driver, opts: UploadOptions, onLog: Logger, pageFactory?: PageFactory) {
    this.d = driver
    this.onLog = onLog
    this.pageFactory = pageFactory
    this.opts = {
      visibility: opts.visibility || '仅自己可见',
      strictVerify: opts.strictVerify !== false,
      ...opts,
    }
  }

  /**
   * 批量投稿：**每个视频单独投一个稿件**，互不相干。
   *
   * 2026-12-05 用户定调：「为什么要靠删除啊，你就不能一个一个上传吗」。
   * 旧实现是「首个视频走完整流程 + 后续做成同一稿件的分P」，但分P 态下
   *   · B站 把上传区 .video-entrance 设成 display:none（0x0，无处可点）
   *   · 历史任务会被延迟几十秒反复恢复成卡片
   * 结果就是「一次上传变成 3 个 / 6 个一模一样的视频」。
   *
   * 现在第 2 个起先换一个全新的干净投稿页，再走同样的 7 步 ——
   * 结构上就没有「同一稿件多个视频」这回事了。
   */
  async runBatch(tasks: UploadTask[]): Promise<BatchResult> {
    // 这个集合是**本批次**去重用的，每次开头必须清空。
    // 不清会跨批次累积：用户重试用同一批视频时会被静默跳过，日志只剩「已投稿，跳过」，
    // 看起来像根本没跑（2026-12-05 实测踩坑）。
    BiliUploader.submitted.clear()

    const results: TaskResult[] = []
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i]
      const name = task.name || basename(task.path)
      const title = parseTitle(name)
      const res: TaskResult = {
        path: task.path,
        name,
        title,
        ok: false,
        submitted: false,
        steps: [],
        screenshots: [],
      }

      this.onLog('')
      this.onLog(`===== 第 ${i + 1}/${tasks.length} 个视频: ${name} =====`)

      if (BiliUploader.submitted.has(task.path)) {
        this.onLog('该文件在本批次已成功投稿，跳过（防重复投稿）')
        res.ok = true
        res.submitted = true
        res.steps.push({ step: 'skip', ok: true, detail: '本批次已投稿' })
        results.push(res)
        continue
      }

      try {
        // 上一个稿件已经投出去了，必须换一张白纸 —— 否则新视频会变成它的分P
        if (i > 0) await this.gotoFreshPage(i + 1)
        await this.runSingleVideo(task, res)
        res.ok = true
        res.submitted = true
        BiliUploader.submitted.add(task.path)
        this.onLog(`《${title}》投稿完成（独立稿件）`)
      } catch (err) {
        res.error = (err as Error).message
        this.onLog(`✗ 第 ${i + 1} 个视频失败: ${res.error}`)
        const shot = await this.d.screenshot(`fail-${i + 1}`, this.opts.screenshotDir)
        if (shot) res.screenshots.push(shot)
        try {
          const snap = await this.d.call('snapshot')
          this.onLog(`现场快照: ${JSON.stringify(snap).slice(0, 600)}`)
        } catch { /* 快照失败不影响结果 */ }
      }

      results.push(res)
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

  /** 为第 n 个视频换一个全新的干净投稿页 */
  private async gotoFreshPage(n: number): Promise<void> {
    if (!this.pageFactory) {
      throw new Error(
        `第 ${n} 个视频需要独立稿件，但没有提供新投稿页工厂（pageFactory）。` +
          '继续复用当前页面会把它变成上一个稿件的分P —— 已中止，避免投出重复视频'
      )
    }
    this.onLog(`第 ${n} 个视频换新投稿页（独立稿件，不复用上一稿的页面）`)
    this.d = await this.pageFactory()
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

  // ===================== 单个视频：完整 7 步 =====================
  // 每个视频都走这一段（不再有「首个 / 后续分P」之分），且各自在一个全新稿件的页面上跑。
  private async runSingleVideo(task: UploadTask, res: TaskResult): Promise<void> {
    const name = res.name

    // Step 1: 上传文件
    await this.step('上传文件', res, async () => {
      await this.d.ensureAgent()
      // 风控验证码会整页接管，先等人工过验证，否则后面全是超时误报
      await this.waitRiskCaptchaCleared('上传前')
      // 必须在设置文件之前处理草稿询问框，否则会上传出「旧草稿 + 本次」两个视频
      await this.dismissDraftRecovery()
      // 开跑前页面必须是 0 卡片。标签复用/上次运行残留都会把旧卡片带进来，
      // 一上传就变成「3 个一模一样的视频」（2026-12-05 12:51 真实事故：
      // 手动开的窗口 + App 自己开的窗口两个投稿页并存，复用到不干净的那个）。
      await this.ensureCleanPage()
      const input = await this.d.waitForOrThrow(
        async () => {
          const r = await this.d.call<{ ok: boolean; primary?: boolean; selector?: string }>('findVideoInput', true)
          return r.ok && r.primary ? r : null
        },
        { timeoutMs: TIMEOUTS.pageReady, intervalMs: 400, timeoutMessage: '未找到主上传入口 .bcc-upload-wrapper' }
      )
      this.onLog(`找到上传入口: ${input.selector}`)
      await this.d.setFileToInput([task.path], 'video')
      this.onLog('文件已交给浏览器（走磁盘路径，未进内存）')
    })

    // Step 2: 等表单
    await this.step('等待表单', res, async () => {
      await this.d.waitForOrThrow(
        async () => {
          const r = await this.d.call<{ ok: boolean }>('findTitleInput')
          return r.ok ? r : null
        },
        { timeoutMs: TIMEOUTS.formReady, intervalMs: 500, timeoutMessage: '等待投稿表单超时（600s）' }
      )
      this.onLog('表单已就绪')
      // 表单出来时卡片已渲染，此刻校验最准（防止旧草稿分P 混进来）
      await this.assertSingleTaskCard(1, res.name)
    })

    // Step 3: 填标题
    await this.step('填写标题', res, async () => {
      await this.setTitleStrict(res.title)
    })

    // Step 4: 创作声明
    await this.step('创作声明', res, async () => {
      await this.setDeclarationStrict()
    })

    // Step 5: 可见范围
    await this.step('可见范围', res, async () => {
      await this.setVisibilityStrict()
    })

    // Step 6: 封面
    let frames: FrameResult | null = null
    await this.step('设置封面', res, async () => {
      frames = await this.setCoverStrict(task.path, name)
    })

    // Step 7: 终检 + 投稿
    await this.step('终检', res, async () => {
      // 声明/可见范围/封面这几步之间，B站 可能又把历史任务恢复出来 —— 投稿前再校准一次
      await this.assertSingleTaskCard(1, name)
      await this.verifyBeforeSubmit(res.title, true, 1)
    })

    await this.step('投稿', res, async () => {
      await this.submitStrict()
    })

    cleanupFrames(frames?.ratio43, frames?.ratio169)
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

  /** 删掉第 index 张视频卡片（点选该卡片 → .task-delete → 二次确认「确定」） */
  private async deleteTaskCard(index: number): Promise<boolean> {
    const card = await this.d.call<{ ok: boolean; name?: string; c?: Rect }>('findTaskCard', index)
    if (!card.ok || !card.c) return false

    // 关键：B站 只给**当前选中的那张卡片**渲染 .task-delete（全页面只有一个，且不跟随悬停）。
    // 所以必须先点一下卡片把它选中，删除按钮才会出现（2026-12-05 实测）。
    await this.d.clickAt(card.c, { delayMs: 60 })
    await this.d.sleep(600)

    let del = await this.d.call<{ ok: boolean; c?: Rect; reason?: string }>('findTaskDelete', index)
    if (!del.ok || !del.c) {
      // 再试一次（选中后的重渲染有延迟）
      await this.d.sleep(600)
      del = await this.d.call<{ ok: boolean; c?: Rect; reason?: string }>('findTaskDelete', index)
    }
    if (!del.ok || !del.c) {
      this.onLog(`删除第 ${index + 1} 张卡片失败：${del.reason || '找不到删除按钮'}`)
      return false
    }
    await this.d.clickAt(del.c, { delayMs: 80 })
    const confirm = await this.d.waitFor(
      async () => {
        const r = await this.d.call<{ ok: boolean; c?: Rect }>('findDeleteConfirm')
        return r.ok && r.c ? r : null
      },
      { timeoutMs: 5000, intervalMs: 250 }
    )
    if (confirm?.c) await this.d.clickAt(confirm.c, { delayMs: 80 })
    await this.d.sleep(700)
    this.onLog(`已删除卡片「${card.name || index + 1}」`)
    return true
  }

  /**
   * 清空页面上所有视频卡片（每个视频开跑前用）。
   *
   * 这些卡片不是本地草稿 —— 清 indexeddb/local_storage 之后仍会出现，
   * 说明是 B站 账号侧记住的上次投稿留下的任务。只能一个个删。
   * 每个视频现在都开全新页面，正常情况下这里应该是 0 张；这道清理只是最后的安全网，
   * 目的仍然是「一个视频 = 一个稿件 = 一张卡片」，绝不允许带着多余卡片上传。
   */
  private async cleanupAllCards(): Promise<void> {
    for (let round = 1; round <= 20; round++) {
      const before = await this.d.call<{ count: number; texts: string[] }>('countTaskCards')
      if (before.count === 0) return
      if (round === 1) this.onLog(`清理残留卡片：${before.count} 张（${before.texts.join(' / ')}）`)
      const ok = await this.deleteTaskCard(0)
      if (!ok) throw new Error('残留视频卡片删除失败，为避免投出重复视频，已中止')
      const after = await this.d.call<{ count: number }>('countTaskCards')
      if (after.count >= before.count) {
        throw new Error(`删除后卡片数没有减少（${before.count} → ${after.count}），已中止`)
      }
    }
    const rest = await this.d.call<{ count: number }>('countTaskCards')
    if (rest.count > 0) throw new Error(`残留卡片删不干净（还剩 ${rest.count} 张），已中止`)
  }

  /**
   * 开跑前保证页面是「0 卡片」的干净状态。
   *
   * 残留卡片的来源有两个：
   *   1. 标签复用（CDP 接管一个还带着上次任务的标签）
   *   2. B站 账号侧记住的上次投稿任务 —— 清 indexeddb/local_storage、开新标签都挡不住
   *      （2026-12-05 实测：清完存储 + 新标签，上传稳定 1 张；但 App 那次仍出现 3 张 / 6 张）
   * 所以这里直接删干净；删不掉就中止，绝不在脏页面上继续上传。
   */
  private async ensureCleanPage(): Promise<void> {
    const cards = await this.d.call<{ count: number; texts: string[] }>('countTaskCards')
    if (cards.count === 0) return
    await this.cleanupAllCards()
    const rest = await this.d.call<{ count: number }>('countTaskCards')
    if (rest.count > 0) {
      throw new Error(`上传前页面仍有 ${rest.count} 个视频卡片，清理失败，已中止`)
    }
    this.onLog('页面已清空，从干净状态开始')
  }

  /**
   * 校验页面卡片数 == 期望数量（一个视频一个稿件，期望恒为 1）。
   *
   * 多了就尝试**删掉多余的**（保留本次上传那张，按文件名匹配），
   * 因为 B站 会在上传之后、甚至填表过程中把历史投稿任务恢复出来；
   * 删不掉才中止 —— 绝不允许带着多余卡片去投稿。
   */
  private async assertSingleTaskCard(expected: number, keepName?: string): Promise<void> {
    const cards = await this.d.call<{ count: number; texts: string[] }>('countTaskCards')
    if (cards.count === expected) return

    if (cards.count > expected) {
      this.onLog(`卡片数 ${cards.count} 多于期望 ${expected}（${cards.texts.join(' / ')}），清理多余卡片...`)
      await this.cleanupExtraCards(expected, keepName)
      return
    }

    throw new Error(`页面只有 ${cards.count} 个视频卡片，期望 ${expected} 个（上传可能没生效），已中止`)
  }

  /** 只保留本次上传的卡片，其余删掉；删完仍不等于期望数就抛错 */
  private async cleanupExtraCards(expected: number, keepName?: string): Promise<void> {
    const norm = (s: string) => s.replace(/\.mp4$/i, '').trim().toLowerCase()
    const target = keepName ? norm(keepName) : ''
    const before = await this.d.call<{ count: number; texts: string[] }>('countTaskCards')

    // 找出「本次上传」那张：名字包含我们的文件名。找不到就不敢乱删，直接中止
    let keepIdx = -1
    if (target) {
      for (let i = 0; i < before.texts.length; i++) {
        if (norm(before.texts[i]).includes(target)) { keepIdx = i; break }
      }
    }
    if (keepIdx < 0) {
      throw new Error(
        `页面有 ${before.count} 个卡片，但找不到本次上传的「${keepName || '?'}」（${before.texts.join(' / ')}）。` +
          '不敢盲目删除，已中止'
      )
    }

    // 从后往前删，避免下标错位
    for (let i = before.count - 1; i >= 0; i--) {
      if (i === keepIdx) continue
      await this.deleteTaskCard(i)
    }

    const after = await this.d.call<{ count: number; texts: string[] }>('countTaskCards')
    if (after.count !== expected) {
      throw new Error(
        `清理后仍有 ${after.count} 个视频卡片（${after.texts.join(' / ')}），期望 ${expected} 个，已中止`
      )
    }
    this.onLog(`已清理多余卡片，当前 ${after.count} 张`)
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

    // 3. 定位封面 image input（两个比例）
    const inputs = await this.d.waitForOrThrow(
      async () => {
        const r = await this.d.call<{ ok: boolean; count: number }>('findCoverInputs')
        return r.ok ? r : null
      },
      { timeoutMs: TIMEOUTS.coverInput, intervalMs: 300, timeoutMessage: '未找到封面 image input' }
    )
    this.onLog(`找到 ${inputs.count} 个封面比例入口`)

    // 4. 逐个注入（4:3 给首页推荐，16:9 给个人空间）
    const files = inputs.count >= 2 ? [frames.ratio43, frames.ratio169] : [frames.ratio43]
    for (let i = 0; i < Math.min(inputs.count, files.length); i++) {
      await this.d.setFileToInput([files[i]], 'cover', i)
      this.onLog(`已注入封面 ${i + 1}/${files.length}: ${basename(files[i])}`)
      await this.d.sleep(400)
    }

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

    // 6. 点「完成」并确认弹窗关闭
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
      const closed = await this.d.waitFor(
        async () => {
          const s = await this.d.call<{ closed: boolean }>('coverDialogState')
          return s.closed ? s : null
        },
        { timeoutMs: TIMEOUTS.coverDialogClose, intervalMs: 250 }
      )
      if (closed) {
        this.onLog(`封面已确认（按钮: ${btn.label}）`)
        return frames
      }
      this.onLog(`弹窗未关闭，第 ${attempt} 次点击「完成」...`)
    }

    throw new Error('封面「完成」点击后弹窗未关闭')
  }

  /**
   * 终检：投稿前把四项设置读回来核对。
   * 这是旧方案最大的缺口 —— 现在任何一项不符都不会投稿。
   */
  private async verifyBeforeSubmit(expectedTitle: string, checkTitle: boolean, expectedCards: number): Promise<void> {
    if (!this.opts.strictVerify) {
      this.onLog('终检已关闭（strictVerify=false），跳过')
      return
    }
    this.onLog('投稿前终检...')
    const problems: string[] = []

    // 卡片数必须等于期望值（一个视频一个稿件，期望恒为 1）。多了少了都不能投：
    // 多了会把历史任务一起投成重复视频，少了说明上传没生效。
    const cards = await this.d.call<{ count: number; texts: string[] }>('countTaskCards')
    if (cards.count !== expectedCards) {
      problems.push(`页面有 ${cards.count} 个视频卡片（${cards.texts.join(' / ')}），期望 ${expectedCards} 个`)
    }

    if (checkTitle) {
      const t = await this.d.call<{ ok: boolean; value: string }>('readTitle')
      if (!t.ok || !t.value.trim()) {
        problems.push(`标题为空或未找到输入框`)
      } else if (t.value.trim() !== expectedTitle.trim()) {
        problems.push(`标题不符（期望「${expectedTitle}」，实际「${t.value}」）`)
      }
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
    this.onLog(`终检通过（标题${checkTitle ? ' / ' : '跳过 / '}声明 ${decl.value} / 可见范围 ${this.opts.visibility}）`)
  }

  /** 投稿：等按钮可用 → 真实点击 → 验证生效。不允许「点不动就跳过」 */
  private async submitStrict(): Promise<void> {
    // 点投稿是被风控盯得最紧的一步，最容易弹验证码
    await this.waitRiskCaptchaCleared('投稿前')
    this.onLog('准备投稿...')

    const btn = await this.d.waitFor(
      async () => {
        const r = await this.d.call<{ ok: boolean; enabled: boolean; c?: Rect }>('findSubmitButton')
        return r.ok && r.enabled ? r : null
      },
      { timeoutMs: TIMEOUTS.submitBtnReady, intervalMs: 1000 }
    )
    if (!btn) {
      const cur = await this.d.call<{ ok: boolean; enabled?: boolean }>('findSubmitButton')
      throw new Error(
        cur.ok
          ? `「立即投稿」按钮 ${TIMEOUTS.submitBtnReady / 1000}s 内始终禁用（上传或封面未完成）。旧方案此时只 warn 后继续，会造成假成功`
          : '未找到「立即投稿」按钮'
      )
    }

    for (let attempt = 1; attempt <= 2; attempt++) {
      // 重试时重新取坐标（页面可能已滚动 / 按钮换了 DOM），但拿不到就退回上一次的坐标，
      // 别把 undefined 交给 clickAt（会点到 (0,0)，落到浏览器工具栏上）
      let target: Rect | undefined = btn.c
      if (attempt > 1) {
        const again = await this.d.call<{ ok: boolean; c?: Rect }>('findSubmitButton')
        if (again.ok && again.c) target = again.c
      }
      if (!target) throw new Error('「立即投稿」按钮坐标已失效（页面结构变化），无法点击')
      await this.d.clickAt(target, { delayMs: 80 })
      this.onLog(attempt === 1 ? '已点击「立即投稿」' : '重试点击「立即投稿」')

      const confirmed = await this.d.waitFor(
        async () => {
          const r = await this.d.call<{ ok: boolean; enabled?: boolean }>('findSubmitButton')
          // 按钮禁用 = 进入提交态；按钮消失 = 已跳转
          if (r.ok && !r.enabled) return { how: 'disabled' }
          if (!r.ok) return { how: 'gone' }
          const prog = await this.d.call<boolean>('submitProgressShown')
          return prog ? { how: 'progress' } : null
        },
        { timeoutMs: TIMEOUTS.submitVerify, intervalMs: 400 }
      )
      if (confirmed) {
        this.onLog(`投稿已提交（信号: ${confirmed.how}）`)
        return
      }

      const box = await this.d.call<{ ok: boolean; text: string }>('findMessageBox')
      if (box.ok) {
        throw new Error(`出现二次确认弹窗（${box.text}），需人工确认。本次不视为已投稿`)
      }
    }

    throw new Error('点击「立即投稿」两次均未确认生效，不视为已投稿')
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
