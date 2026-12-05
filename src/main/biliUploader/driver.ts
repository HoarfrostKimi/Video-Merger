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

export interface WaitOptions {
  timeoutMs: number
  intervalMs?: number
  /** 超时时的错误文案；不填则用默认 */
  timeoutMessage?: string
  /** 每次轮询的日志（调试用） */
  onTick?: (elapsedMs: number) => void
}

export class Driver {
  constructor(
    public readonly conn: CdpConnection,
    public readonly sessionId: string,
    private readonly onLog: Logger
  ) {}

  /** 在页面里执行同步表达式并取回 JSON 结果 */
  async eval<T = any>(expression: string): Promise<T> {
    const wrapped = expression.includes(AGENT_GLOBAL) ? expression : expression
    const res = await this.conn.send<{ result: { value?: T; objectId?: string; description?: string }; exceptionDetails?: any }>(
      'Runtime.evaluate',
      {
        expression: wrapped,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      this.sessionId,
      60000
    )
    if (res.exceptionDetails) {
      const d = res.exceptionDetails
      throw new Error(`页面执行异常: ${d.exception?.description || d.text || 'unknown'}`)
    }
    return res.result.value as T
  }

  /** 调用 pageAgent 的 api 方法 */
  call<T = any>(method: string, ...args: unknown[]): Promise<T> {
    const argList = args.map((a) => JSON.stringify(a)).join(', ')
    return this.eval<T>(`${AGENT_GLOBAL}.${method}(${argList})`)
  }

  /** 注入探针脚本（页面导航后需要重新注入） */
  async ensureAgent(): Promise<void> {
    const exists = await this.eval<boolean>(`typeof window.${AGENT_GLOBAL} === 'object'`).catch(() => false)
    if (exists) return
    // 源码以换行开头：Runtime.evaluate 按表达式解析，交给括号包裹避免 ASI 歧义
    await this.eval(`(${PAGE_AGENT_SOURCE.trim()})`)
    const ok = await this.eval<boolean>(`typeof window.${AGENT_GLOBAL} === 'object'`)
    if (!ok) throw new Error('注入页面探针失败')
  }

  /**
   * Node 侧轮询等待 —— 替代页面内 setTimeout。
   * 关键：timeout 用 Node 的墙钟判定，不受页面节流影响。
   */
  async waitFor<T>(
    probe: () => Promise<T | null | false | undefined>,
    opts: WaitOptions
  ): Promise<T | null> {
    const interval = opts.intervalMs ?? 300
    const start = Date.now()
    for (;;) {
      let res: T | null | false | undefined
      try {
        res = await probe()
      } catch (err) {
        // 探针本身抛错（页面导航中、元素被重建等）视为「条件未满足」，继续轮询
        if (Date.now() - start >= opts.timeoutMs) {
          throw new Error(`${opts.timeoutMessage || '等待超时'}（最后一次探针异常: ${(err as Error).message}）`)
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
    let chooser: { backendNodeId?: number; frameId?: string } | null = null
    const off = this.conn.on('Page.fileChooserOpened', (p: any, sid?: string) => {
      if (!sid || sid === this.sessionId) chooser = p
    })
    try {
      await this.clickRect(target2)
      for (let i = 0; i < 16 && !chooser; i++) await this.sleep(150)
      if (!chooser?.backendNodeId) return false
      // file chooser 拿到的临时 input 会被 Vue 很快换掉，backendNodeId 偶发失效 —— 重试几次
      let lastErr: Error | null = null
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await this.conn.send('DOM.setFileInputFiles', { files, backendNodeId: chooser.backendNodeId }, this.sessionId)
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

  async setFileToInput(files: string[], picker: 'video' | 'cover', index = 0): Promise<void> {
    if (picker === 'video') {
      // ===================== 视频只走 file chooser，绝不伪造事件 =====================
      // 2026-12-05 受控实验（scripts/probe-dispatch-count.ts，同一个 50KB 测试视频，读 `.task` 卡片数）：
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
    const registered = await this.eval<boolean>(`(() => {
      const list = (window.__biliAgentCoverInputs || [])
      const el = list[${index}]
      if (!el || !document.body.contains(el)) return false
      window.__biliAgentTarget = el
      return true
    })()`)
    if (!registered) throw new Error(`未登记 cover file input（index=${index}）`)

    // 拿 objectId
    const { result } = await this.conn.send<{ result: { objectId: string } }>(
      'Runtime.evaluate',
      { expression: 'window.__biliAgentTarget', returnByValue: false },
      this.sessionId
    )
    if (!result.objectId) throw new Error('无法获取 file input 的 objectId')

    await this.conn.send(
      'DOM.setFileInputFiles',
      { files, objectId: result.objectId },
      this.sessionId
    )

    // 关键：DOM.setFileInputFiles 只是把文件写进 input.files，**不会派发事件**。
    // B站 的 Vue 上传组件监听 change/input，收不到通知就完全不动 ——
    // 表现为「文件已设置但一直停在等待表单直到超时」（2026-12-05 实测）。
    //
    // 事件必须在**同一个 objectId** 上派发，不能回到 window.__biliAgentInput 引用：
    // 设置文件会触发 Vue 重渲染、替换 input 节点，旧引用会脱离 DOM（2026-12-05 第二次踩坑）。
    // Runtime.callFunctionOn 的 this 就是那个 objectId 指向的节点，绝对不会错。
    const dispatched = await this.conn.send<{ result: { value?: { ok: boolean; reason?: string; fileName?: string; size?: number } } }>(
      'Runtime.callFunctionOn',
      {
        objectId: result.objectId,
        // userGesture 必须为 true：B站 上传组件会检查用户激活状态，
        // 没有用户手势时 change 事件被无视 —— 表现为 input.files 有值但页面毫无反应
        // （2026-12-05 复现：普通派发 8s 无反应，补 userGesture 后立即出表单）。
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

    // 关键补充：B站 上传组件会检查用户激活状态（user activation）。
    // Runtime.callFunctionOn 的 userGesture 在部分 Chromium 版本上不生效，
    // 表现为 input.files 有文件、事件也派发了，但页面毫无反应（不出表单、不上传）。
    // 这里再用 Runtime.evaluate（固定 userGesture: true）对当前主 input 补派发一次：
    // 既覆盖「节点被 Vue 替换」的情况，也保证事件带着用户手势。
    // 重复派发 change 是无害的（同一份 FileList）。
    const kicked = await this.eval<boolean>(`(() => {
      var inp = document.querySelector('.bcc-upload-wrapper input[type="file"]')
      if (!inp || !inp.files || inp.files.length === 0) return false
      var opts = { bubbles: true, cancelable: true, composed: true }
      inp.dispatchEvent(new Event('input', opts))
      inp.dispatchEvent(new Event('change', opts))
      return true
    })()`).catch(() => false)
    if (!kicked) {
      this.onLog('注意: 未能对主上传入口补派发 change（可能已被 Vue 替换），继续等待页面响应')
    }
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
      const file = join(outDir, `${Date.now()}-${label}.jpg`)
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
