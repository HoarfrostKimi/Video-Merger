// uploader.ts - 投稿编排：全程一个投稿页，逐个视频填表并点「立即投稿」（B站 排队自动提交）+ 终检
//
// 实际策略（与代码实现保持一致）：
//   - 第 1 个视频走主上传区，后续项点「添加视频」加入队列并点对应卡片切换编辑表单
//   - 每个视频填完表单、终检通过后点一次「立即投稿」（不点第二次防重复），B站 排队自动提交
//   - 点击方式按步骤混用 Input.dispatchMouseEvent 真实坐标事件与 DOM 事件序列/element.click（按组件兼容性选择）
//   - 标题/声明/可见范围/封面/终检失败即抛错中止当前项；加文件后失败或断连会中止后续项防串稿
//      （旧方案「可见范围匹配不到就 log 跳过」= 稿件可能意外公开，是最严重的隐患）

import { basename } from 'path'
import { Driver, isFatalCdpError, type Logger, type Rect } from './driver'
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
  /** 提交前是否强制终检（默认 true，建议不要关） */
  strictVerify?: boolean
  /** 截图目录 */
  screenshotDir?: string
  // 已移除从未接线的 declaration / closePageOnFinish（防误用：早投未落地关页会取消自动提交）。
  // 结束后是否关标签页统一由 RunOptions.closeTab 显式控制，默认 false。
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
  coverInput: 60000,        // 等两块画布渲染（第 2 个视频时页面在传两个大文件，渲染会慢）
  coverUploaded: 20000,
  coverConfirm: 20000,
  coverDialogClose: 8000,
  cardAppear: 120000,
  uploadComplete: 1800000, // 等视频传完（大文件可能几十分钟）
  submitBtnReady: 60000,   // 等「立即投稿」可用（上传+封面处理完）
  submitVerify: 20000,     // 点完投稿后等确认信号
  captcha: 600000,         // 风控验证码：等人工完成，最长 10 分钟
}

/** B 站标题最大长度（预先收敛，保证 setTitleStrict/终检比较的是同一个期望值） */
export const BILI_TITLE_MAX = 80

export function limitBiliTitle(text: string, max: number = BILI_TITLE_MAX): string {
  return Array.from(text || '').slice(0, max).join('')
}

/** 从文件名解析投稿标题：剥干净日期/合并版/_HHMMSS 后保留日期并前置，最长 80 字 */
export function parseTitle(fileName: string): string {
  const name = fileName.replace(/\.(?:mp4|flv|mkv|avi|mov|webm|blv|m4s)$/i, '')
  const dateMatch = name.match(/(\d{4})[-_](\d{2})[-_](\d{2})/)
  const title = cleanTitle(fileName)
  const raw = dateMatch && title !== name
    ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]} ${title}`
    : title
  return limitBiliTitle(raw)
}

export function cleanTitle(fileName: string): string {
  const name = fileName.replace(/\.(?:mp4|flv|mkv|avi|mov|webm|blv|m4s)$/i, '')
  let title = name.replace(/^(?:\d{4}[-_]\d{2}[-_]\d{2})\s*[_\s]*/, '').trim()
  // 循环剥后缀：先剥「合并版」、再剥尾部 _HHMMSS、再剥尾部日期，多轮直到稳定（兼容新旧命名）
  for (let round = 0; round < 4; round++) {
    const before = title
    title = title
      .replace(/(?:\s*_*\s*合并版)+$/g, '')
      .replace(/\s*_\s*\d{6}$/, '')
      .replace(/\s*_?\s*\d{4}[-_]\d{2}[-_]\d{2}$/, '')
      .replace(/[\s_]+$/g, '')
      .trim()
    if (title === before) break
  }
  return limitBiliTitle(title || name)
}
const VISIBILITY_OPTIONS = ['公开可见', '仅自己可见', '仅互关可见']

export class BiliUploader {
  /** 投稿页（全程只用这一个页面，和插件一样） */
  private d: Driver
  private readonly onLog: Logger
  private readonly opts: Required<Pick<UploadOptions, 'visibility' | 'strictVerify'>> & UploadOptions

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
   * 批量投稿：**全程同一个页面**，逐个视频「上传 → 填它自己的表单 → 点投稿」，点完就走。
   *
   * 2026-12-05 用户最终定调（沿用插件 `bilibili-extension/src/content/flow.js`）：
   *   - 「不需要开新的页面，你就直接填下个表单就行，会按顺序投稿的」
   *   - 「第二个不是 P，就是单纯第二个视频，用对应视频的封面就行」
   *   - 「不需要等上传完成再投稿，表单填完就行」
   *
   * 插件流程（flow.js batchUpload）：
   *   第 1 个：主上传区上传 → 等表单 → 标题/声明/可见范围/封面 → 点「立即投稿」
   *   第 2~N 个：「添加视频」加进队列 → 等卡片 → **点那张卡片**进它的编辑表单
   *              → 声明/可见范围/封面 → 点「立即投稿」（点完不等待，继续下一个）
   * B站 会按顺序自动提交，所以不换页、也不等上传完成。
   */
  async runBatch(tasks: UploadTask[]): Promise<BatchResult> {
    // 实例内按路径去重（无跨实例共享 static Set）：同一批传重复路径不会重复入队投稿
    const seenPaths = new Set<string>()
    const batchTasks = tasks.filter((t) => {
      if (!t || !t.path || seenPaths.has(t.path)) return false
      seenPaths.add(t.path)
      return true
    })

    const results: TaskResult[] = batchTasks.map((task) => {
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
    this.onLog(`===== 本次 ${batchTasks.length} 个视频 → 同一个页面，按顺序逐个投稿 =====`)

    for (let i = 0; i < batchTasks.length; i++) {
      const task = batchTasks[i]
      const res = results[i]
      this.onLog('')
      this.onLog(`----- 第 ${i + 1}/${batchTasks.length} 个视频: ${res.name} -----`)

      try {
        await this.runSingleVideo(task, res, i)
        res.ok = true
        res.submitted = true
        this.onLog(`✓ 《${res.title}》已点投稿（B站 会按顺序自动提交）`)
      } catch (err) {
        const msg = (err as Error).message
        res.error = msg
        this.onLog(`✗ 第 ${i + 1} 个视频失败: ${msg}`)
        const shot = await this.d.screenshot(`fail-${i + 1}`, this.opts.screenshotDir).catch(() => null)
        if (shot) res.screenshots.push(shot)
        try {
          const snap = await this.d.call('snapshot')
          this.onLog(`现场快照: ${JSON.stringify(snap).slice(0, 600)}`)
        } catch { /* 快照失败不影响结果 */ }

        const fatal = isFatalCdpError(err) || this.d.conn.isClosed
        const uploadStepOk = res.steps.some((s) => s.step === '上传文件' && s.ok)
        if (fatal || uploadStepOk) {
          // 断连，或文件已加进页面后失败（现场有残留卡片/未切表单）→ 中止后续，防把下一个视频填进上一个表单
          const reason = fatal
            ? 'CDP 连接/页面已断开，后续任务未执行'
            : '前序任务在加入文件后失败（页面现场未清理），已中止后续任务以防串稿/重复投稿'
          for (let j = i + 1; j < results.length; j++) {
            results[j].error = reason
          }
          this.onLog(`⛔ ${reason}`)
          break
        }
        // 文件尚未加入页面的前置失败：页面仍干净，可安全继续下一项
      }
    }

    this.onLog('')
    const okNow = results.filter((r) => r.ok).length
    if (okNow < results.length) {
      this.onLog(`本批未全部完成：成功 ${okNow}/${results.length}，失败或未执行 ${results.length - okNow} 个。`)
    } else {
      this.onLog('全部视频都已按流程提交 —— 视频传完后 B站 会按顺序自动提交。')
    }
    this.onLog('⚠ 在所有视频传完之前，不要关闭投稿页面（关页会取消自动投稿）')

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
   * 单个视频走完整流程：加进队列 → （第 2 个起）点它自己的卡片 → 等表单
   * → 填标题/声明/可见范围/封面 → 复核 → 终检 → 点投稿（不等上传完成）。
   *
   * 2026-12-05 用户最终定调：
   *   - 「不需要开新的页面，你就直接填下个表单就行，会按顺序投稿的」
   *   - 「第二个不是 P，就是单纯第二个视频，用对应视频的封面就行」
   *   - 「每个 P 填完都点投稿」「声明每 P 都设，分区不动」
   *   - 「不需要等上传完成再投稿，表单填完就行」
   *
   * 全程同一个页面：第 1 个走主上传区；第 2 个起点「添加视频」加进队列，
   * 再**点那张卡片**把「基本设置」切到它自己（B站 的表单是跟着当前选中卡片走的），
   * 然后填它自己的标题 / 封面（ffmpeg 从它自己截帧）/ 声明 / 可见范围，最后点投稿。
   *
   * @param index 这个视频在本批里的序号（0 起），用来判断走主上传区还是「添加视频」
   */
  private async runSingleVideo(task: UploadTask, res: TaskResult, index: number): Promise<void> {
    const expectedCards = index + 1

    // Step 1: 把这个视频加进页面
    await this.step('上传文件', res, async () => {
      await this.d.ensureAgent()
      // 风控验证码会整页接管，先等人工过验证，否则后面全是超时误报
      await this.waitRiskCaptchaCleared('上传前')

      if (index === 0) {
        // 必须在设置文件之前处理草稿询问框，否则会上传出「旧草稿 + 本次」两个视频
        await this.dismissDraftRecovery()
        // 开跑前页面必须是 0 卡片：只要有一张残留卡片，投出去就会多一个视频。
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
        await this.d.setFileToInput([task.path], 'video')
      } else {
        // 第 2 个起：不换页，点任务列表右上角的「添加视频」把文件加进队列
        this.onLog('点「添加视频」把这个视频加进队列（不换页）')
        await this.d.setFileViaAddVideo([task.path])
      }
      this.onLog('文件已交给浏览器（走磁盘路径，未进内存）')
    })

    // Step 1.5: 第 2 个起必须**点这张卡片**，否则「基本设置」还是上一个视频的
    // （用户截图：选中第 2 个卡片时标题/分区才变成它自己的）
    if (index > 0) {
      await this.step('选中该视频卡片', res, async () => {
        const keyword = res.name.replace(/\.[^.]+$/, '')
        const card = await this.d.waitForOrThrow(
          async () => {
            const r = await this.d.call<{ ok: boolean; c?: Rect; index?: number; reason?: string }>('findTaskCard', keyword, index)
            return r.ok && r.c ? r : null
          },
          {
            timeoutMs: TIMEOUTS.cardAppear,
            intervalMs: 500,
            timeoutMessage: `等卡片「${keyword}」出现超时（120s）`,
          }
        )
        await this.d.clickRect(card.c as Rect)
        this.onLog(`已点中第 ${(card.index ?? 0) + 1} 张卡片 → 表单切换到《${res.title}》`)
      })
    }

    // Step 2: 等表单（视频卡片渲染出来）
    await this.step('等待表单', res, async () => {
      await this.d.waitForOrThrow(
        async () => {
          const r = await this.d.call<{ ok: boolean }>('findTitleInput')
          return r.ok ? r : null
        },
        { timeoutMs: TIMEOUTS.formReady, intervalMs: 500, timeoutMessage: '等待投稿表单超时（600s）' }
      )
      this.onLog('表单已就绪')
      if (index === 0) {
        // 第 1 个视频：硬断言只有 1 张卡片（历史上重复投稿就是这里漏掉的）
        await this.assertCardCount(expectedCards, '上传视频后')
      } else {
        // 第 2 个起：上一个视频点完投稿后，B站 可能把卡片区收起 / 重排，
        // 硬断言「卡片数 = 序号 + 1」会误杀整批。这里只记日志，
        // 真正保证不出错的是上一步「已点中自己的卡片」。
        const cards = await this.d.call<{ count: number; texts: string[] }>('countTaskCards')
        if (cards.count !== expectedCards) {
          this.onLog(`⚠ 页面有 ${cards.count} 张卡片（${cards.texts.join(' / ')}），期望 ${expectedCards} 张 —— 继续（已点中自己的卡片）`)
        }
      }
    })

    // Step 3: 趁视频还在上传，先把这个视频的表单填完
    // （2026-12-05 用户反馈「投稿后你没有帮我完成表单」：大文件要传十几分钟，
    //   等传完再填表，用户会一直盯着空表单）
    await this.step('填写标题', res, async () => {
      await this.setTitleStrict(res.title)
    })

    await this.step('创作声明', res, async () => {
      await this.setDeclarationStrict()
    })

    await this.step('可见范围', res, async () => {
      await this.setVisibilityStrict()
    })

    const framesRef: { value: FrameResult | null } = { value: null }
    try {
      await this.step('设置封面', res, async () => {
        framesRef.value = await this.setCoverStrict(task.path, res.name)
      })

      // Step 4: 表单复核 + 补填（填表期间页面可能重渲染，缺哪项补哪项）
      await this.step('表单复核', res, async () => {
        framesRef.value = await this.ensureFormFilled(res.title, task.path, res.name, framesRef.value)
      })

      // Step 5: 终检 —— 第 1 个视频硬断言卡片数；第 2 个起核对表单四项（不伪做恒真的卡片数核对）
      await this.step('终检', res, async () => {
        if (index === 0) {
          await this.dismissDraftRecovery()
          await this.assertCardCount(expectedCards, '投稿前')
          await this.verifyBeforeSubmit(res.title, expectedCards)
        } else {
          await this.verifyBeforeSubmit(res.title, undefined)
        }
      })

      // Step 6: 投稿 —— **不等上传完成**，表单填完就点「立即投稿」，
      // 点完直接回去填下一个视频的表单；B站 会按顺序自动提交
      await this.step('投稿', res, async () => {
        await this.submitStrict()
      })
    } finally {
      cleanupFrames(framesRef.value?.ratio43, framesRef.value?.ratio169)
    }
  }

  /**
   * 复核表单，缺哪项补哪项。
   *
   * 填表期间页面可能重渲染（上传进度刷新、封面弹窗开关），标题 / 声明 / 可见范围 / 封面
   * 都可能被清掉。投稿前逐项读回来核对，缺了就补 —— 宁可重填一次，也不能投出半空的表单。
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
      const next = await this.setCoverStrict(videoPath, name)
      if (out) cleanupFrames(out.ratio43, out.ratio169)
      out = next
    } else if (!cov.ok) {
      this.onLog(`表单复核：封面状态查不到（${cov.reason || '未知'}），跳过封面复核`)
    } else {
      this.onLog('表单复核：标题 / 声明 / 可见范围 / 封面都还在')
    }

    return out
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

  /** 创作声明：打开下拉 → 点选项 → 读回目标值（无需标注类文案）。不允许跳过 */
  private async setDeclarationStrict(): Promise<void> {
    this.onLog('设置创作声明...')
    const label = await this.d.call<{ ok: boolean }>('findDeclarationLabel')
    if (!label.ok) throw new Error('未找到「创作声明」标签（B站改版？需更新选择器）')
    // 创作声明目标固定为「内容无需标注」等无需声明文案（与 pageAgent.readDeclaration 判据一致）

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

    // 打开**之前**先给页面上已有的封面弹窗拍个快照：
    // 第 2 个视频投稿时，第 1 个视频的封面弹窗还留在页面里（而且并没有被隐藏，
    // 只是叠在下面），光看「可见性」分不出新旧 —— 之后所有封面定位都只认
    // 「快照之外的那个弹窗」，也就是本次刚打开的这一个。
    const snap = await this.d.call<{ ok: boolean; count: number }>('snapshotCoverHeads')
    if (snap.count > 0) this.onLog(`页面上已有 ${snap.count} 个封面弹窗残留，本次只认新打开的那个`)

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
          const s = await this.d.call<{ open: boolean; heads?: number; snapshot?: number }>('coverDialogState')
          // 必须比快照多出一个弹窗头，才算「本次新开的那个」真的打开了
          return s.open && (s.heads ?? 0) > (s.snapshot ?? 0) ? s : null
        },
        { timeoutMs: TIMEOUTS.coverDialog, intervalMs: 300 }
      ) !== null
    }
    if (!dialogOpen) throw new Error('封面弹窗三次尝试后仍未出现（或没能与残留弹窗区分开）')
    const st = await this.d.call<{ heads?: number; snapshot?: number }>('coverDialogState')
    this.onLog(`封面弹窗已打开（入口: ${entry.label}；弹窗头 ${st.snapshot ?? 0} → ${st.heads ?? 0}）`)

    // 3. 等两块比例画布都渲染出来（4:3 = 首页推荐，16:9 = 个人空间）
    //
    // 2026-12-05 第 2 个视频踩坑：10s 超时 + 探针全局取第一个匹配 + 探针抛异常被吞，
    // 结果「截图里两块画布明明都在」却只报一句「未找到 4:3 / 16:9 两块封面画布」。
    // 现在：超时放到 60s（页面同时在传两个大视频时画布渲染会慢）、
    // 每 5s 把「缺哪块 / 为什么缺」打进日志、失败时把诊断（弹窗数 / 画布类名 / 标题文案）一起抛出。
    let lastReason = ''
    let lastNotice = Date.now()
    const panels = await this.d.waitFor(
      async () => {
        const a = await this.d.call<{ ok: boolean; reason?: string; how?: string; diag?: unknown }>('coverRatioPanel', '43')
        const b = await this.d.call<{ ok: boolean; reason?: string; how?: string; diag?: unknown }>('coverRatioPanel', '169')
        if (a.ok && b.ok) return { a, b }
        lastReason = `4:3 ${a.ok ? 'OK' : a.reason || '未找到'}；16:9 ${b.ok ? 'OK' : b.reason || '未找到'}`
        const diag = a.diag || b.diag
        if (diag) lastReason += `；诊断 ${JSON.stringify(diag).slice(0, 400)}`
        if (Date.now() - lastNotice > 5000) {
          lastNotice = Date.now()
          this.onLog(`等封面画布中… ${lastReason}`)
        }
        return null
      },
      { timeoutMs: TIMEOUTS.coverInput, intervalMs: 300 }
    )
    if (!panels) {
      throw new Error(
        `未找到 4:3 / 16:9 两块封面画布（等了 ${TIMEOUTS.coverInput / 1000}s）。最后状态：${lastReason || '未知'}`
      )
    }
    this.onLog(`4:3 与 16:9 两块封面画布都在（定位方式: 4:3=${panels.a.how}, 16:9=${panels.b.how}）`)

    // 4. 填封面：**主路径 = 直接往每个比例各自的 image input 写文件**（对齐插件 steps/cover.js）
    //
    // 2026-12-05 定位到的关键事实：B站 的封面编辑器给 4:3 / 16:9 各准备了一个隐藏的 image input，
    // 往里面写文件就填对应比例 —— 不需要「点画布切激活态 + 点上传入口等文件选择框」。
    // 旧路线在第 2 个视频上整套失效（画布切不成激活态、文件选择框弹不出来），
    // 每个比例还要重试 2 次，所以又慢又只填得上一张；这里改成写 input，快且两个比例都能填。
    const wrote = await this.fillCoverByInputs(frames)
    if (!wrote) {
      this.onLog('按比例写 input 失败 → 退回旧路线（点画布切激活态 + 等文件选择框）')
      const got43 = await this.fillCoverSlot('43', frames.ratio43)
      const got169 = await this.fillCoverSlot('169', frames.ratio169)
      if (!got169) this.onLog('⚠ 16:9 画布仍为空（两张封面没能各传各的）')
      if (got43 && got169) this.onLog('两张封面已分别填进 4:3 与 16:9 画布')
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
      const clickWay = await this.d.clickCoverConfirm()
      if (clickWay === 'dom') this.onLog('封面「完成」按钮被窗口下沿截断（中心点在视口外），已改用按钮元素级点击')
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
          // 先按 input 直写 16:9（快），不行才退回「点画布 + 等文件选择框」的旧路线
          const again = (await this.writeCoverInput('169', frames.ratio169)) || (await this.fillCoverSlot('169', frames.ratio169))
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
   * 主路径：按比例往各自的 image input 写文件（插件 steps/cover.js 的做法）。
   *
   * - 能从祖先容器判断出比例（类名 editor_4_3 / editor_16_9 或文案 4:3 / 16:9）→ 各写各的裁剪图；
   * - 判断不出来 → 与插件一致：把 4:3 那张写进**所有** image input（保证两个比例都有图），并如实打日志；
   * - 一个 input 都没有 → 返回 false，让上层退回旧路线。
   *
   * 写完逐个比例复核「画布里真的出图了」，没有就再补写一次。
   */
  private async fillCoverByInputs(frames: FrameResult): Promise<boolean> {
    type Map = {
      ok: boolean
      count: number
      inputs: Array<{ i: number; ratio: string; accept: string }>
      reason?: string
    }
    const probe = (): Promise<Map> => this.d.call<Map>('coverInputsByRatio')
    const first = await probe()

    if (!first.ok || !first.count) {
      this.onLog(`封面弹窗里没找到 image input（${first.reason || '数量为 0'}）`)
      return false
    }
    this.onLog(
      `找到 ${first.count} 个封面 image input：` +
        first.inputs.map((x) => `#${x.i}=${x.ratio || '比例未知'}`).join('，')
    )

    // 每个比例只计划写一次，并用「原位置 pos」做重新探测后的位置参考（不能用按比例的 ordinal 当下标用）
    const usedStart = new Set<number>()
    const plan: Array<{ ratio: '43' | '169'; pos: number }> = []
    for (const ratio of ['43', '169'] as const) {
      const init = first.inputs.find((x) => x.ratio === ratio && !usedStart.has(x.i))
        || first.inputs.find((x) => !x.ratio && !usedStart.has(x.i))
      if (init) {
        usedStart.add(init.i)
        plan.push({ ratio, pos: first.inputs.indexOf(init) })
      }
    }
    if (!plan.length) return false

    const done: Record<'43' | '169', boolean> = { '43': false, '169': false }
    const writtenIndices: number[] = []

    for (const item of plan) {
      const { ratio } = item
      const file = ratio === '169' ? frames.ratio169 : frames.ratio43
      const label = ratio === '169' ? '16:9' : '4:3'
      // 每写一个都重新探测：写文件会触发 Vue 重渲染、替换 input 节点，下标可能错位
      const now = await probe()
      if (!now.ok || !now.count) {
        this.onLog(`写 ${label} 前重新探测失败（${now.reason || '数量为 0'}）`)
        continue
      }
      let target = now.inputs.find((x) => x.ratio === ratio && !writtenIndices.includes(x.i))
      if (!target) {
        const atPos = now.inputs[item.pos]
        if (atPos && !writtenIndices.includes(atPos.i) && (!atPos.ratio || atPos.ratio === ratio)) target = atPos
      }
      if (!target) target = now.inputs.find((x) => !x.ratio && !writtenIndices.includes(x.i))

      if (!target) {
        this.onLog(`${label} 没有剩余独立的封面 input（共 ${now.inputs.length} 个，另一个 input 已写过另一比例），不重复覆盖`)
        continue
      }
      try {
        await this.d.setFileToInput([file], 'cover', target.i)
        writtenIndices.push(target.i)
        done[ratio] = true
        this.onLog(`已写入 ${label} 封面 input #${target.i}: ${basename(file)}`)
      } catch (err) {
        this.onLog(`写 ${label} 封面 input #${target.i} 失败: ${(err as Error).message}`)
      }
      await this.d.sleep(600)
    }

    // 只有 1 个 input 导致 16:9 没独立 input 可写时，单独走画布激活兜底补 16:9（绝不往 #0 再写一遍把 4:3 覆盖掉）
    if (done['43'] && !done['169']) {
      this.onLog('单独用画布激活路线补传 16:9（不覆盖已写好的 4:3）')
      done['169'] = await this.fillCoverSlot('169', frames.ratio169)
    }

    // 复核两个比例的画布是否真的出图 —— 只作日志，不因为「没探测到图」就退回慢的旧路线
    for (const ratio of ['43', '169'] as const) {
      if (!done[ratio]) continue
      const label = ratio === '169' ? '16:9' : '4:3'
      const st = await this.d.waitFor(
        async () => {
          const r = await this.d.call<{ ok: boolean; filled: boolean }>('coverPanelFilled', ratio)
          return r.ok && r.filled ? r : null
        },
        { timeoutMs: 6000, intervalMs: 400 }
      )
      this.onLog(st ? `${label} 画布已出图` : `${label} 画布暂未探到图（继续，不回退旧路线）`)
    }
    return done['43'] || done['169']
  }

  /**
   * 只往某一个比例自己的 image input 写一张图（点「不同步，手动编辑」后补 16:9 用）。
   * 比例判断不出来就返回 false，交给旧路线。
   */
  private async writeCoverInput(ratio: '43' | '169', file: string): Promise<boolean> {
    const label = ratio === '169' ? '16:9' : '4:3'
    const map = await this.d.call<{
      ok: boolean
      count: number
      inputs: Array<{ i: number; ratio: string }>
    }>('coverInputsByRatio')
    if (!map.ok) return false
    const hit = map.inputs.find((x) => x.ratio === ratio)
    if (!hit) {
      this.onLog(`没找到 ${label} 自己的 input（现有: ${map.inputs.map((x) => x.ratio || '未知').join('/')}）`)
      return false
    }
    try {
      await this.d.setFileToInput([file], 'cover', hit.i)
      await this.d.sleep(600)
      this.onLog(`已写入 ${label} 封面 input #${hit.i}: ${basename(file)}`)
      const filled = await this.d.waitFor(
        async () => {
          const r = await this.d.call<{ ok: boolean; filled: boolean }>('coverPanelFilled', ratio)
          return r.ok && r.filled ? r : null
        },
        { timeoutMs: 6000, intervalMs: 400 }
      )
      this.onLog(filled ? `${label} 画布已出图` : `${label} 画布暂未探到图（继续）`)
      return true
    } catch (err) {
      this.onLog(`写 ${label} 封面 input 失败: ${(err as Error).message}`)
      return false
    }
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

      // 真实鼠标点不中（多半是画布没切成激活态）→ 用元素级 click() 兜底激活一次再试。
      // 2026-12-05 第 2 个视频：定位到残留弹窗时，真实点击全部落空，
      // 两次重试都白等；这里把「激活」单独拎出来补救，能明显缩短封面这一步的耗时。
      if (attempt === 1) {
        const act = await this.d.call<{ ok: boolean; how?: string; reason?: string }>('activateCoverPanel', ratio)
        if (act.ok) this.onLog(`${label} 画布已用元素级点击切成激活态（${act.how}）`)
        else this.onLog(`元素级点击也没能激活 ${label} 画布（${act.reason || '未知'}）`)
        await this.d.sleep(500)
      } else {
        await this.d.sleep(800)
      }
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
    // 16:9 也给一次 input 兜底：先确保 16:9 是激活态，再写同一个 input
    const act = await this.d.call<{ ok: boolean; how?: string; reason?: string }>('activateCoverPanel', ratio)
    this.onLog(act.ok ? `16:9 已切成激活态（${act.how}），再写 input 兜底` : `16:9 仍非激活态（${act.reason || '未知'}），仍尝试写 input`)
    await this.d.call('findCoverInputs')
    await this.d.setFileToInput([file], 'cover', 0).catch((e) => this.onLog(`16:9 写 input 兜底失败: ${(e as Error).message}`))
    await this.d.sleep(1200)
    const p = await this.d.call<{ ok: boolean; active?: boolean }>('coverRatioPanel', ratio)
    return !!(p.ok && p.active)
  }

  /**
   * 终检：投稿前把四项设置读回来核对。
   * 这是旧方案最大的缺口 —— 现在任何一项不符都不会投稿。
   */
  private async verifyBeforeSubmit(expectedTitle: string, expectedCards?: number): Promise<void> {
    if (!this.opts.strictVerify) {
      this.onLog('终检已关闭（strictVerify=false），跳过')
      return
    }
    this.onLog('投稿前终检...')
    const problems: string[] = []

    // 第 1 个视频传明确期望卡片数做硬断言；第 2 个起不伪做恒真核对，只严查四项表单与报错
    if (expectedCards !== undefined) {
      const cards = await this.d.call<{ count: number; texts: string[] }>('countTaskCards')
      if (cards.count !== expectedCards) {
        problems.push(`页面有 ${cards.count} 个视频卡片（${cards.texts.join(' / ')}），期望 ${expectedCards} 个`)
      }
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
   * 投稿：**表单填完就点「立即投稿」，不等上传完成**（2026-12-05 用户要求）。
   *
   * B站 会在视频传完后自动提交（页面出现「等待视频上传完成后自动提交」）。
   * 关键约束：点了之后**绝不能关页 / 导航 / 换页**，否则自动投稿会被取消 ——
   * 所以全程只用这一个页面，点完立刻回去填下一个视频的表单（用户：「点击投稿后就能填下一个的表单了」）。
   *
   * 兜底：如果上传未完成时按钮不可点，就退回「等上传完成再点」，并在日志里说清楚。
   *
   * 确认信号（只认正向受理信号，绝不把按钮禁用/消失单独当成功，也不盲目点第二次）：
   *   waitAuto   页面出现「等待视频上传完成后自动提交」
   *   submitting 页面出现「投稿中 / 正在提交」
   *   landed     已离开投稿页或出现明确成功提示
   */
  private async submitStrict(): Promise<void> {
    // 点投稿是被风控盯得最紧的一步，最容易弹验证码
    await this.waitRiskCaptchaCleared('投稿前')
    this.onLog('准备投稿（不等上传完成，表单填完就投）...')

    const findBtn = async () => {
      const r = await this.d.call<{ ok: boolean; enabled: boolean; c?: Rect; inViewport?: boolean }>('findSubmitButton')
      return r.ok && r.enabled ? r : null
    }

    // 先试「现在就点」：给 15s 找可点的按钮
    let btn = await this.d.waitFor(findBtn, { timeoutMs: 15000, intervalMs: 500 })
    let early = false
    if (btn) {
      early = true
      this.onLog('上传未完成也先点「立即投稿」→ B站 会等视频传完后自动提交')
    } else {
      this.onLog('上传未完成时「立即投稿」不可点 → 退回「等上传完成再投稿」')
      await this.waitUploadComplete()
      btn = await this.d.waitFor(findBtn, { timeoutMs: TIMEOUTS.submitBtnReady, intervalMs: 1000 })
      if (!btn) {
        const cur = await this.d.call<{ ok: boolean; enabled?: boolean; reason?: string }>('findSubmitButton')
        throw new Error(
          cur.ok
            ? `「立即投稿」按钮 ${TIMEOUTS.submitBtnReady / 1000}s 内始终禁用（上传或封面未完成）。旧方案此时只 warn 后继续，会造成假成功`
            : `未找到「立即投稿」按钮（${cur.reason || '未知'}）`
        )
      }
    }

    await this.clickSubmit(btn)
    const confirmed = await this.confirmSubmitted()

    if (!confirmed) {
      // 绝不二次盲点：只区分「有二次确认弹窗」与「无提交正信号」如实报错，交由人工核对防重复投稿
      const box = await this.d.call<{ ok: boolean; text: string }>('findMessageBox')
      if (box.ok) throw new Error(`出现二次确认弹窗（${box.text}），需人工确认。本次不视为已投稿`)
      throw new Error('点击「立即投稿」后未拿到明确提交信号，已停止自动重试以防重复投稿（请人工核对页面）')
    }

    this.onLog(`投稿请求已被接受（信号: ${confirmed.how}）`)

    // 2026-12-05 用户要求：**点完投稿就继续填下一个视频的表单，不等上传完成、不换页**。
    // B站 会按顺序自动提交 —— 但这个投稿页面必须**保持打开**（关页/导航会取消自动投稿）。
    if (early) {
      this.onLog('已点投稿：视频传完后 B站 会自动提交。请保持投稿页面打开，不要关闭浏览器')
      await this.d.sleep(800)
      return
    }

    await this.waitSubmissionLanded()
  }

  /**
   * 等提交真正落地（仅用于「等上传完成才点投稿」的兜底路径）。
   *
   * 判据：出现「投稿成功 / 投稿完成」、或页面已离开投稿页（跳到稿件管理）。
   * 拿不到明确信号也不抛错 —— 请求已被 B站 受理，如实打日志即可。
   *
   * 提前点投稿的正常路径**不等**这个（2026-12-05 用户要求：点完投稿就继续下一个视频）。
   */
  private async waitSubmissionLanded(): Promise<void> {
    const landed = await this.d.waitFor(
      async () => {
        const st = await this.d.call<{ url?: string; waitAuto?: boolean; submitting?: boolean; text?: string }>('submitLanded')
        return st.text ? { how: st.text } : null
      },
      { timeoutMs: 120000, intervalMs: 1000 }
    )
    if (landed) {
      this.onLog(`投稿已提交完成（${landed.how}）`)
      // 给提交请求一点落地时间，避免下一个视频紧接着换页把它打断
      await this.d.sleep(2000)
      return
    }
    this.onLog('⚠ 120s 内没等到明确的「投稿成功」信号（请求已被 B站 受理），继续下一个视频')
  }

  /** 等提交生效信号（见 submitStrict 的注释） */
  private async confirmSubmitted(): Promise<{ how: string } | null> {
    return this.d.waitFor<{ how: string }>(
      async () => {
        const st = await this.d.call<{ waitAuto: boolean; submitting: boolean }>('uploadStatus')
        if (st.waitAuto) return { how: 'waitAuto' }
        if (st.submitting) return { how: 'submitting' }
        const landed = await this.d.call<{ text?: string }>('submitLanded')
        if (landed && landed.text) return { how: 'landed' }
        return null // disabled / gone 单独不算提交成功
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
}
