// driver.ts - Node 侧驱动：等待、真实鼠标事件、文件注入、截图
//
// 为什么这一层是 A 方案的核心：
//   所有「等待」都是 Node 的 setTimeout 轮询 + Runtime.evaluate 调同步函数。
//   Node 的 timer 不受浏览器后台节流影响，所以黑屏 / 最小化 / 显示器关闭都不会误判超时。
//   所有「点击」走 Input.dispatchMouseEvent —— 这是浏览器合成器级的真实输入事件，
//   isTrusted=true，比页面内 dispatchEvent 更像真人操作，对风控更友好。

import { writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { CdpConnection } from './cdp'
import { PAGE_AGENT_SOURCE, AGENT_GLOBAL } from './pageAgent'

export interface Rect {
  x: number
  y: number
  w: number
  h: number
  visible: boolean
}

export type Logger = (msg: string) => void

/**
 * 致命错误：CDP 连接断了 / 页面 target 没了。
 *
 * 这类错误**继续轮询永远不会有结果**，必须立刻抛出去。
 * 2026-12-05 事故：浏览器在第 2 个 P 加进去之后退出（profile 里 exited_cleanly=true，无崩溃转储），
 * 而 waitFor 把「CDP 连接已关闭」当成普通探针异常吞掉，照旧轮询到 uploadComplete（30 分钟），
 * 日志一行都不打 —— 用户看到的就是「上传永远无法完成」。
 */
const FATAL_CDP_PATTERNS = [
  /CDP 连接已关闭/,
  /CDP 连接已主动关闭/,
  /CDP 连接异常/,
  /CDP 发送失败/,
  /Target closed/i,
  /Session with given id not found/i,
  /Inspected target navigated or closed/i,
  /No target with given id/i,
  /Target crashed/i,
]

/** 这次异常是否意味着「浏览器/页面已经没了，再等也没用」 */
export function isFatalCdpError(err: unknown): boolean {
  const msg = (err as Error)?.message || ''
  return FATAL_CDP_PATTERNS.some((p) => p.test(msg))
}

export const CONNECTION_LOST_MESSAGE =
  'CDP 连接已断开：浏览器已退出或投稿页被关闭，投稿无法继续。' +
  '请重新发起投稿，上传过程中不要关闭浏览器窗口（可以最小化/黑屏，但不能关窗口）'

export interface WaitOptions {
  timeoutMs: number
  intervalMs?: number
  /** 超时时的错误文案；不填则用默认 */
  timeoutMessage?: string
  /** 每次轮询的日志（调试用） */
  onTick?: (elapsedMs: number) => void
}

export class Driver {
  private isolatedContextId: number | null = null

  constructor(
    public readonly conn: CdpConnection,
    public readonly sessionId: string,
    private readonly onLog: Logger
  ) {
    this.conn.on('Runtime.executionContextsCleared', (_p: unknown, sid?: string) => {
      if (!sid || sid === this.sessionId) this.isolatedContextId = null
    })
    this.conn.on('Runtime.executionContextDestroyed', (p: { executionContextId?: number } | undefined, sid?: string) => {
      if ((!sid || sid === this.sessionId) && p?.executionContextId === this.isolatedContextId) {
        this.isolatedContextId = null
      }
    })
  }

  /** 在当前 frame 创建独立隔离世界（与页面共享 DOM 但 window 全局互不可见） */
  private async ensureIsolatedContext(): Promise<void> {
    if (this.isolatedContextId !== null) return
    try {
      const tree = await this.conn.send<{ frameTree?: { frame?: { id?: string } } }>(
        'Page.getFrameTree', {}, this.sessionId, 8000
      )
      const frameId = tree?.frameTree?.frame?.id
      if (!frameId) return
      const res = await this.conn.send<{ executionContextId?: number }>(
        'Page.createIsolatedWorld',
        { frameId, worldName: 'vm-bili-uploader', grantUniversalAccess: false },
        this.sessionId,
        8000
      )
      if (typeof res?.executionContextId === 'number') this.isolatedContextId = res.executionContextId
    } catch {
      // 不支持时回落默认上下文（单测最小 conn stub / 旧内核兼容）
      this.isolatedContextId = null
    }
  }

  /** 在隔离世界执行同步表达式（页面脚本无法覆盖其中的探针全局） */
  async eval<T = unknown>(expression: string): Promise<T> {
    const ctxParams = this.isolatedContextId !== null ? { contextId: this.isolatedContextId } : {}
    const res = await this.conn.send<{ result?: { value?: T; objectId?: string; description?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
        ...ctxParams,
      },
      this.sessionId,
      60000
    )
    if (res.exceptionDetails) {
      const d = res.exceptionDetails
      throw new Error(`页面执行异常: ${d.exception?.description || d.text || 'unknown'}`)
    }
    return res.result?.value as T
  }

  /** 调用 pageAgent 的 api 方法：method 限标识符，参数 undefined 序列化为字面 undefined 防拼出语法错误 */
  call<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(method)) {
      return Promise.reject(new Error(`非法探针方法名: ${method}`))
    }
    const argList = args.map((a) => (a === undefined ? 'undefined' : JSON.stringify(a))).join(', ')
    return this.eval<T>(`${AGENT_GLOBAL}.${method}(${argList})`)
  }

  /** 注入探针脚本（在隔离世界执行；页面导航/上下文销毁后重新创建并注入） */
  async ensureAgent(): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.ensureIsolatedContext()
      const exists = await this.eval<boolean>(`typeof window.${AGENT_GLOBAL} === 'object'`).catch(() => false)
      if (exists) return
      try {
        // 源码以换行开头：Runtime.evaluate 按表达式解析，交给括号包裹避免 ASI 歧义
        await this.eval(`(${PAGE_AGENT_SOURCE.trim()})`)
        const ok = await this.eval<boolean>(`typeof window.${AGENT_GLOBAL} === 'object'`)
        if (ok) return
      } catch {
        // 上下文可能刚好在导航中被销毁 → 清掉缓存 contextId 下一轮重建
      }
      this.isolatedContextId = null
    }
    throw new Error('注入页面探针失败')
  }

  /**
   * Node 侧轮询等待 —— 替代页面内 setTimeout。
   * 关键：timeout 用 Node 的墙钟判定，不受页面节流影响。
   *
   * 异常分两类：
   *   - 致命（连接断开 / target 没了）→ 立刻抛，不再浪费几十分钟
   *   - 其它（页面导航中、元素被重建）→ 继续轮询，但每 15s 把异常打进日志，
   *     绝不出现「日志一行不动、不知道程序在干什么」的黑盒等待
   */
  async waitFor<T>(
    probe: () => Promise<T | null | false | undefined>,
    opts: WaitOptions
  ): Promise<T | null> {
    const interval = opts.intervalMs ?? 300
    const start = Date.now()
    let lastErr: Error | null = null
    let lastErrNotice = Date.now()
    for (;;) {
      if (this.conn.isClosed) {
        throw new Error(`${opts.timeoutMessage || '等待失败'}：${CONNECTION_LOST_MESSAGE}`)
      }
      let res: T | null | false | undefined
      try {
        res = await probe()
        lastErr = null
      } catch (err) {
        if (isFatalCdpError(err)) {
          throw new Error(`${opts.timeoutMessage || '等待失败'}：${(err as Error).message}。${CONNECTION_LOST_MESSAGE}`)
        }
        // 探针本身抛错（页面导航中、元素被重建等）视为「条件未满足」，继续轮询
        lastErr = err as Error
        if (Date.now() - lastErrNotice > 15000) {
          lastErrNotice = Date.now()
          this.onLog(`   探针异常，仍在等待: ${lastErr.message}`)
        }
        if (Date.now() - start >= opts.timeoutMs) {
          throw new Error(`${opts.timeoutMessage || '等待超时'}（最后一次探针异常: ${lastErr.message}）`)
        }
        await this.sleep(interval)
        continue
      }
      if (res) return res as T
      const elapsed = Date.now() - start
      if (elapsed >= opts.timeoutMs) {
        if (opts.onTick) opts.onTick(elapsed)
        return null
      }
      opts.onTick?.(elapsed)
      await this.sleep(Math.min(interval, Math.max(50, opts.timeoutMs - elapsed)))
    }
  }

  sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
  }

  /** 等待条件成立，失败抛错 */
  async waitForOrThrow<T>(probe: () => Promise<T | null | false | undefined>, opts: WaitOptions): Promise<T> {
    const res = await this.waitFor(probe, opts)
    if (!res) throw new Error(opts.timeoutMessage || `等待超时（${opts.timeoutMs}ms）`)
    return res
  }

  /**
   * 真实鼠标点击（Input.dispatchMouseEvent）。
   * 先 mouseMoved → mousePressed → mouseReleased，浏览器会生成 isTrusted 事件，
   * 且会正确触发 mousedown / mouseup / click 以及 pointer 事件序列。
   */
  async clickRect(rect: Rect, opts: { delayMs?: number } = {}): Promise<void> {
    if (!rect || !rect.visible) throw new Error('点击目标不可见')
    const x = rect.x
    const y = rect.y

    // 视口保护（2026-12-05 第 2 个视频事故）：坐标在视口外时，真实鼠标事件会落到
    // **浏览器自己的界面**上 —— 落在标签栏就等于替用户关了标签页，Chrome 随之干净退出，
    // CDP 断开，日志只剩「连接已断开」。宁可这一步明确失败，也绝不能点出去。
    const vp = await this.call<{ w: number; h: number }>('viewport').catch(() => null)
    if (vp && vp.w > 0 && vp.h > 0) {
      if (x < 0 || y < 0 || x >= vp.w || y >= vp.h) {
        throw new Error(
          `点击坐标在视口外（x=${x}, y=${y}，视口 ${vp.w}x${vp.h}）—— 已拒绝点击，` +
            '避免点到浏览器窗口外/标签栏。目标中心点超出当前视口（可能被窗口下沿截断或需先滚动），应改用元素级点击兜底。'
        )
      }
    }

    const base = { x, y, button: 'left' as const, buttons: 0, clickCount: 1 }

    await this.conn.send('Input.dispatchMouseEvent', { ...base, type: 'mouseMoved', buttons: 0 }, this.sessionId)
    await this.sleep(opts.delayMs ?? 40)
    await this.conn.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: 1 }, this.sessionId)
    await this.sleep(opts.delayMs ?? 40)
    await this.conn.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 }, this.sessionId)
  }

  /** 按中心点直接点击（用于 agent 返回的 {c: rect} 结构） */
  async clickAt(c: Rect | undefined, opts?: { delayMs?: number }): Promise<void> {
    if (!c) throw new Error('缺少点击坐标')
    await this.clickRect(c, opts)
  }

  /**
   * 点击封面弹窗「完成」按钮：优先真实鼠标事件；弹窗底栏被窗口高度挤到视口外时，
   * 退回对弹窗内该按钮自身的 DOM 点击（绝不向视口外坐标发 Input.dispatchMouseEvent）。
   */
  async clickCoverConfirm(): Promise<'mouse' | 'dom'> {
    await this.ensureAgent()
    const info = await this.call<{ ok: boolean; enabled?: boolean; c?: Rect; inViewport?: boolean }>('findCoverConfirm')
    if (!info.ok || !info.c) throw new Error('未找到封面「完成」按钮')
    if (info.inViewport !== false) {
      try {
        await this.clickAt(info.c, { delayMs: 60 })
        return 'mouse'
      } catch (err) {
        if (!/视口外/.test((err as Error)?.message || '')) throw err
      }
    }
    const r = await this.call<{ ok: boolean; reason?: string }>('clickCoverConfirmDom')
    if (!r.ok) throw new Error(`封面「完成」按钮无法点击（视口外兜底也失败：${r.reason || '未知'}）`)
    return 'dom'
  }

  /** 真实鼠标悬停（.task-delete 这类按钮只在 hover 时渲染，必须真的把指针移上去） */
  async hover(c: Rect): Promise<void> {
    if (!c) return
    await this.conn.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: c.x,
      y: c.y,
      button: 'none',
      clickCount: 0,
    }, this.sessionId)
  }

  /** 把浏览器窗口切到前台（验证码/人工确认时需要用户看得见） */  async bringToFront(): Promise<void> {
    await this.conn.send('Page.bringToFront', {}, this.sessionId).catch(() => { /* 个别内核不支持，忽略 */ })
  }

  /**
   * 在**同一个标签页**里导航到新地址。
   *
   * 两个坑都得防：
   *   1. 不要用「关掉当前标签 + 新建标签」换页 —— 关掉最后一个标签会让 Chrome 直接退出，
   *      CDP 连接随之断开（「CDP 连接已关闭」）。
   *   2. 投稿页挂了 beforeunload，直接导航会弹出「离开此网站？」对话框把命令卡住
   *      （2026-12-05 实测：Page.navigate 超时 60s，截图也超时）。
   *      订阅 Page.javascriptDialogOpening 自动点「离开」。
   */
  async navigate(url: string): Promise<void> {
    this.isolatedContextId = null
    const accept = (p: { type?: string; message?: string } | undefined) => {
      this.onLog(`页面弹出「${p?.message || p?.type || '确认'}」→ 自动选「离开」`)
      return this.conn.send('Page.handleJavaScriptDialog', { accept: true }, this.sessionId).catch(() => { /* ignore */ })
    }
    const off = this.conn.on('Page.javascriptDialogOpening', (p: { type?: string; message?: string } | undefined, sid?: string) => {
      if (sid && sid !== this.sessionId) return
      void accept(p)
    })
    try {
      try {
        await this.conn.send('Page.navigate', { url }, this.sessionId, 30000)
      } catch {
        // 对话框可能在我们订阅之前就打开了：主动接受一次再重试
        await this.conn.send('Page.handleJavaScriptDialog', { accept: true }, this.sessionId).catch(() => { /* ignore */ })
        await this.conn.send('Page.navigate', { url }, this.sessionId, 30000)
      }
    } finally {
      off()
    }
  }

  /** 把元素滚到视口中央（真实点击依赖坐标） */
  async scrollTo(selector: string): Promise<void> {
    // behavior:'instant' 覆盖页面 CSS 的 scroll-behavior:smooth ——
    // 平滑滚动还没结束就取 rect，坐标会落在滚动途中，真实点击必定点空（2026-12-05 踩坑）
    await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.scrollIntoView({block:'center',inline:'center',behavior:'instant'}); return !!el })()`)
  }

  /**
   * 用 DOM.setFileInputFiles 把磁盘路径直接喂给 file input。
   * 相比旧方案的「本地 HTTP 服务 + fetch blob + DataTransfer」：
   *   - 不占内存（几百 MB 视频不再整体读进 renderer）
   *   - 不受下载失败影响
   *   - 不需要 30 分钟过期清理
   */
  /**
   * 视频文件注入的首选路径：拦截 file chooser + 真实点击上传区。
   *
   * 为什么不用「DOM.setFileInputFiles + 手动派发 Event」作为主路径：
   *   伪造的 change 事件 isTrusted=false，B站 上传组件会时灵时不灵
   *   （2026-12-05 复现：同样代码有时出表单、有时完全没反应，input.files 有值但页面不动）。
   *   拦截 file chooser 后，通过 backendNodeId 设置文件是 Chrome 认可的「用户选了文件」，
   *   change 事件由浏览器自己派发（isTrusted=true），稳定且更接近真人。
   */
  private async setVideoViaFileChooser(files: string[]): Promise<boolean> {
    const target = await this.eval<Rect | null>(`(() => {
      var wrap = document.querySelector('.bcc-upload-wrapper')
      function pick(root) {
        var all = root.querySelectorAll('button, [class*="btn"], [class*="upload"], [class*="drop"], div, span')
        for (var i = 0; i < all.length; i++) {
          var t = (all[i].textContent || '').replace(/\\s+/g, '')
          if (t !== '上传视频' && t !== '点击上传') continue
          var r = all[i].getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) continue
          return all[i]
        }
        return null
      }
      // 「上传视频」按钮可能是 teleport 到 wrap 外面的，先 wrap 内再全文档
      var best = wrap ? (pick(wrap) || pick(document)) : pick(document)
      if (!best && wrap) best = wrap
      if (!best) return null
      best.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      var rr = best.getBoundingClientRect()
      return { x: Math.round(rr.left + rr.width / 2), y: Math.round(rr.top + rr.height / 2), w: Math.round(rr.width), h: Math.round(rr.height), visible: rr.width > 0 && rr.height > 0 }
    })()`)

    // 一个视频一个稿件 —— 上传区一定是可见的（.video-entrance 只在「同一稿件的分P 态」才被隐藏，
    // 那条路已经整条删掉了）。找不到可见的点击目标就是页面没准备好，交给上层重试，
    // 绝不能退到「添加视频」按钮去（那会往当前稿件里再塞一个视频，正是重复的源头）。
    const clickTarget: Rect | null = target && target.visible ? target : null
    if (!clickTarget) return false
    const target2 = clickTarget

    await this.conn.send('Page.setInterceptFileChooserDialog', { enabled: true }, this.sessionId)
    const chooserRef: { value: { backendNodeId?: number; frameId?: string } | null } = { value: null }
    const off = this.conn.on('Page.fileChooserOpened', (p: { backendNodeId?: number; frameId?: string } | undefined, sid?: string) => {
      if (p && (!sid || sid === this.sessionId)) chooserRef.value = p
    })
    try {
      await this.clickRect(target2)
      for (let i = 0; i < 16 && !chooserRef.value; i++) await this.sleep(150)
      const chooser = chooserRef.value
      if (!chooser?.backendNodeId) return false
      const backendNodeId = chooser.backendNodeId
      // file chooser 拿到的临时 input 会被 Vue 很快换掉，backendNodeId 偶发失效 —— 重试几次
      let lastErr: Error | null = null
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await this.conn.send('DOM.setFileInputFiles', { files, backendNodeId }, this.sessionId)
          return true
        } catch (err) {
          lastErr = err as Error
          await this.sleep(120)
        }
      }
      throw lastErr ?? new Error('设置文件失败')
    } finally {
      off()
      await this.conn.send('Page.setInterceptFileChooserDialog', { enabled: false }, this.sessionId).catch(() => { /* ignore */ })
    }
  }

  /**
   * 往封面某个比例面板传一张图。
   *
   * 实测结构（2026-12-05 临时探针 dump，探针脚本已归档清理）：
   *   - 两个比例是**两块独立画布** div.active / div.inactive（.editor_4_3 / .editor_16_9），
   *     不是可切换的标签页；
   *   - 全弹窗**只有一个**「上传封面」入口（.cover-upload），图片只进当前 active 的那块画布。
   *
   * 所以要「老老实实传两个」，顺序必须是：
   *   1) 先点目标比例的标题，把它切成 active
   *   2) 再点「上传封面」→ 拦 file chooser → 设置文件
   * 之前只做第 2 步，两张图都进了 4:3 画布，16:9 一直空着（用户截图反馈「封面没有传16:9」）。
   */
  async setCoverSlot(file: string, ratio: '43' | '169'): Promise<boolean> {
    const label = ratio === '169' ? '16:9' : '4:3'
    let panel = await this.call<{ ok: boolean; active?: boolean; canvas?: Rect; title?: Rect; reason?: string }>(
      'coverRatioPanel',
      ratio
    )
    if (!panel.ok) {
      this.onLog(`找不到 ${label} 比例面板: ${panel.reason || ''}`)
      return false
    }

    // 全程开启文件选择框拦截：切画布过程中即使点到空画布直接弹框也不会卡在系统窗口，而是被我们接住写文件
    await this.conn.send('Page.setInterceptFileChooserDialog', { enabled: true }, this.sessionId)
    const chooserRef: { value: { backendNodeId?: number } | null } = { value: null }
    const off = this.conn.on('Page.fileChooserOpened', (p: { backendNodeId?: number } | undefined, sid?: string) => {
      if (p && (!sid || sid === this.sessionId) && !chooserRef.value) chooserRef.value = p
    })
    const isActive = async (): Promise<boolean> => {
      const p = await this.call<{ ok: boolean; active?: boolean }>('coverRatioPanel', ratio).catch((): { ok: boolean; active?: boolean } => ({ ok: false }))
      return !!(p.ok && p.active)
    }
    try {
      // 1) 先把目标比例切成 active（优先点标题栏——线上实测能切 active 且不弹文件框；再退回点画布中心）
      if (!panel.active) {
        this.onLog(`切换封面编辑比例 → ${label}`)
        if (panel.title) {
          await this.clickRect(panel.title).catch((e) => this.onLog(`点标题激活异常: ${(e as Error).message}`))
          const becameByTitle = await this.waitFor(
            async () => ((await isActive()) ? { ok: true } : null),
            { timeoutMs: 3000, intervalMs: 200 }
          )
          if (!becameByTitle) this.onLog(`点标题未切成激活态，改点画布中心（已开 chooser 拦截）`)
        }
        if (!(await isActive()) && !chooserRef.value) {
          const fresh = await this.call<{ ok: boolean; canvas?: Rect }>('coverRatioPanel', ratio)
          const target = (fresh.ok && fresh.canvas) || panel.canvas
          if (target) {
            await this.clickRect(target).catch((e) => this.onLog(`点画布中心异常: ${(e as Error).message}`))
            await this.waitFor(
              async () => ((await isActive()) || chooserRef.value ? { ok: true } : null),
              { timeoutMs: 2500, intervalMs: 200 }
            )
          }
        }
      }

      // 2) 若画布点击已经弹出 chooser 就直接用；否则点弹窗底部统一「上传封面」入口
      if (!chooserRef.value) {
        if (!(await isActive())) {
          this.onLog(`⚠ ${label} 画布未确认 active，仍尝试点「上传封面」入口（由后续画布出图复核把关）`)
        }
        const entry = await this.call<{ ok: boolean; c?: Rect; reason?: string }>('findCoverUploadEntry')
        if (!entry.ok || !entry.c) {
          this.onLog(`找不到「上传封面」入口: ${entry.reason || ''}`)
          return false
        }
        await this.clickRect(entry.c)
        for (let i = 0; i < 20 && !chooserRef.value; i++) await this.sleep(150)
      }

      const chooser = chooserRef.value
      if (!chooser?.backendNodeId) {
        this.onLog(`点上传封面后未触发文件选择框（${label}）`)
        return false
      }
      const backendNodeId = chooser.backendNodeId
      let lastErr: Error | null = null
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await this.conn.send('DOM.setFileInputFiles', { files: [file], backendNodeId }, this.sessionId)
          return true
        } catch (err) {
          lastErr = err as Error
          await this.sleep(150)
        }
      }
      this.onLog(`封面 setFileInputFiles 失败: ${lastErr ? lastErr.message : '未知'}`)
      return false
    } finally {
      off()
      await this.conn.send('Page.setInterceptFileChooserDialog', { enabled: false }, this.sessionId).catch(() => { /* ignore */ })
    }
  }

  /**
   * 通过「添加视频」按钮把文件加进**当前稿件**（分P）。
   *
   * 与 setVideoViaFileChooser 的区别：那个点的是页面上唯一的「上传视频」大区域
   * （只有 0 卡片时才存在）；4:3 稿件已有卡片后，上传区可能被隐藏，
   * 分P 的正确入口是任务列表右上角的「添加视频」——它同样直接弹 file chooser，
   * 塞完文件卡片数 +1（2026-12-05 实测结论）。
   */
  async setFileViaAddVideo(files: string[]): Promise<void> {
    // 「添加视频」会重渲染整个任务列表，弹出来的临时 input 节点可能在
    // DOM.setFileInputFiles 之前就被 Vue 换掉（实测报 "No node found for given backend id"）。
    // 所以整段「点按钮 → 拦 chooser → 设文件」要能重来：每次重新取按钮坐标、重新弹一个 chooser。
    let lastErr = ''
    for (let attempt = 1; attempt <= 3; attempt++) {
      const btn = await this.waitForOrThrow(
        async () => {
          const r = await this.call<{ ok: boolean; enabled?: boolean; c?: Rect; reason?: string }>('findAddVideoButton')
          return r.ok && r.enabled ? r : null
        },
        { timeoutMs: 20000, intervalMs: 400, timeoutMessage: '没找到「添加视频」按钮（分P 入口）' }
      )
      if (!btn.c) throw new Error('「添加视频」按钮没有可点坐标')

      await this.conn.send('Page.setInterceptFileChooserDialog', { enabled: true }, this.sessionId)
      const chooserRef: { value: { backendNodeId?: number } | null } = { value: null }
      const off = this.conn.on('Page.fileChooserOpened', (p: { backendNodeId?: number } | undefined, sid?: string) => {
        if (p && (!sid || sid === this.sessionId)) chooserRef.value = p
      })
      try {
        await this.clickRect(btn.c)
        for (let i = 0; i < 20 && !chooserRef.value; i++) await this.sleep(150)
        const chooser = chooserRef.value
        if (!chooser?.backendNodeId) throw new Error('点「添加视频」后没有弹出文件选择框')
        const backendNodeId = chooser.backendNodeId
        // 节点可能在几十毫秒内被替换：多试几次，每次稍等再写
        let nodeErr: Error | null = null
        for (let k = 1; k <= 5; k++) {
          try {
            await this.conn.send('DOM.setFileInputFiles', { files, backendNodeId }, this.sessionId)
            return
          } catch (err) {
            nodeErr = err as Error
            await this.sleep(120 * k)
          }
        }
        throw nodeErr ?? new Error('分P 文件设置失败')
      } catch (err) {
        lastErr = (err as Error).message
        this.onLog(`第 ${attempt} 次「添加视频」没成功: ${lastErr}`)
        await this.sleep(800)
      } finally {
        off()
        await this.conn.send('Page.setInterceptFileChooserDialog', { enabled: false }, this.sessionId).catch(() => { /* ignore */ })
      }
    }
    throw new Error(`添加分P 文件失败（已重试 3 次）: ${lastErr}`)
  }

  async setFileToInput(files: string[], picker: 'video' | 'cover', index = 0): Promise<void> {
    if (picker === 'video') {
      // ===================== 视频只走 file chooser，绝不伪造事件 =====================
      // 2026-12-05 受控实验（同一个 50KB 测试视频，读 `.task` 卡片数）：
      //   真 file chooser（浏览器派发 isTrusted 的 change） → 1 张卡片 ✅
      //   伪造 change ×1                                  → 2 张卡片
      //   伪造 input + change                             → 0 张（上传根本不启动）
      //   伪造 (input+change) ×2                          → 5 张卡片
      //   只 setFileInputFiles 不派发                      → 0 张
      // 结论：B站 对「不可信的 change」有一层自己的兜底分支，会把同一个文件多入队一份。
      // 这就是「一次上传变成一堆一模一样的视频」的真正原因 —— 不是草稿恢复。
      // 所以这里彻底删掉「写 input + 伪造事件」的兜底，宁可报错也不重复上传。
      let lastErr = ''
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          if (await this.setVideoViaFileChooser(files)) {
            this.onLog('文件已通过 file chooser 交给浏览器（isTrusted，未进内存）')
            return
          }
          lastErr = '点击上传区后未触发 file chooser'
        } catch (err) {
          lastErr = (err as Error).message
        }
        this.onLog(`第 ${attempt} 次 file chooser 上传失败: ${lastErr}`)
        if (attempt < 2) await this.sleep(600)
      }
      throw new Error(
        `上传视频文件失败: ${lastErr}。` +
          '已放弃「写 input + 伪造事件」兜底 —— 那条路会把同一个视频重复入队成多个卡片。' +
          '请确认上传区可见且未被弹窗遮挡后重试'
      )
    }

    // 以下只剩封面路径（视频在上面已 return 或 throw）。
    //
    // 每次注入前都**自己重新登记**一遍：注入会触发 Vue 重渲染，把 input 节点换掉，
    // 沿用上一次的引用/下标会报「未登记 cover file input（index=1）」
    // （2026-12-05 端到端实测：第一个视频就卡在这，明明 findCoverInputs 返回了 3 个）。
    let elIndex = index
    let registered = false
    let listed = 0
    for (let attempt = 1; attempt <= 4 && !registered; attempt++) {
      const st = await this.call<{ ok: boolean; count: number }>('findCoverInputs')
      listed = st.count || 0
      if (!st.ok) {
        await this.sleep(400)
        continue
      }
      // 比例入口变少时（B站 只留一个 input），退回第 0 个
      elIndex = index < st.count ? index : 0
      registered = await this.eval<boolean>(`(() => {
        const list = (window.__biliAgentCoverInputs || [])
        const el = list[${elIndex}]
        if (!el || !document.body.contains(el)) return false
        window.__biliAgentTarget = el
        return true
      })()`)
      if (!registered) await this.sleep(400)
    }
    if (!registered) {
      throw new Error(`登记封面 file input 失败（想要第 ${index + 1} 个，页面共 ${listed} 个比例入口）`)
    }

    let objectId: string | null = null
    try {
      const ctxParams = this.isolatedContextId !== null ? { contextId: this.isolatedContextId } : {}
      const { result } = await this.conn.send<{ result: { objectId?: string } }>(
        'Runtime.evaluate',
        { expression: 'window.__biliAgentTarget', returnByValue: false, ...ctxParams },
        this.sessionId
      )
      if (!result?.objectId) throw new Error('无法获取 file input 的 objectId')
      objectId = result.objectId

      await this.conn.send(
        'DOM.setFileInputFiles',
        { files, objectId },
        this.sessionId
      )

      // 在同一个 objectId 上带 userGesture 派发事件（封面组件只认 input/change 通知）
      const dispatched = await this.conn.send<{ result: { value?: { ok: boolean; reason?: string; fileName?: string; size?: number } } }>(
        'Runtime.callFunctionOn',
        {
          objectId,
          userGesture: true,
          functionDeclaration: `function () {
            if (!this.files || this.files.length === 0) return { ok: false, reason: 'input.files 为空' }
            var opts = { bubbles: true, cancelable: true, composed: true }
            this.dispatchEvent(new Event('input', opts))
            this.dispatchEvent(new Event('change', opts))
            return { ok: true, fileName: this.files[0].name, size: this.files[0].size }
          }`,
          returnByValue: true,
        },
        this.sessionId
      )
      const info = dispatched.result?.value
      if (!info?.ok) {
        throw new Error(`文件已写入但未派发事件（${info?.reason || '未知'}），B站 不会响应`)
      }
    } finally {
      // 释放远端对象引用，避免同页跨多次任务累积 objectId 句柄
      if (objectId) {
        try { await this.conn.send('Runtime.releaseObject', { objectId }, this.sessionId, 5000) } catch { /* ignore */ }
      }
      try { await this.eval('window.__biliAgentTarget = null') } catch { /* ignore */ }
    }

    // ⚠️ 这里曾经有一段「再对主上传入口 .bcc-upload-wrapper input 补派发一次 change」的兜底，
    // 已**彻底删除** —— 它给封面步骤埋了一颗地雷：
    //   封面上传时主视频 input 里还留着刚才那个视频的文件，补派发 change 会把**同一个视频
    //   再入队一次**。每注入一张封面就多一张同名卡片，2 张封面 → 3 张卡片。
    // （2026-12-05 13:40 实验实测：
    //   上传后 1 张 → 注入封面 1 后 2 张 → 注入封面 2 后 3 张，卡片名全是视频文件名。
    //   这就是「一个视频变 3 个重复视频」的真正原因，跟草稿恢复、分P 都没有关系。）
    // 封面自己的 input 不需要这段兜底：上面 Runtime.callFunctionOn 已经带着 userGesture
    // 在同一个 objectId 上派发过事件，实测「封面上传完成（预览方式: blob）」。
  }

  /** 截图存盘（错误现场取证，比 DOM outerHTML 有用得多） */
  async screenshot(label: string, dir?: string): Promise<string | null> {
    try {
      const res = await this.conn.send<{ data: string }>(
        'Page.captureScreenshot',
        { format: 'jpeg', quality: 80 },
        this.sessionId,
        15000
      )
      const outDir = dir || join(tmpdir(), 'video-merger-bili-logs')
      mkdirSync(outDir, { recursive: true })
      const safeLabel = String(label || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) || 'shot'
      const file = join(outDir, `${Date.now()}-${safeLabel}.jpg`)
      writeFileSync(file, Buffer.from(res.data, 'base64'))
      this.onLog(`已截图: ${file}`)
      return file
    } catch (err) {
      this.onLog(`截图失败: ${(err as Error).message}`)
      return null
    }
  }

  /** 当前页面是否可见（仅用于诊断日志，不参与任何流程判定） */
  async pageVisibility(): Promise<{ hidden: boolean; visibility: string; hasFocus: boolean }> {
    return this.call('probe')
  }
}
