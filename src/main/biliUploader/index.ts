// index.ts - A 方案对外入口：启动浏览器 → 接管投稿页 → 批量投稿
//
// 用法：
//   import { runBiliUpload } from './biliUploader'
//   const result = await runBiliUpload(filePaths, { visibility: '仅自己可见' }, log)

import { launchBrowser, openUploadPage, detectBrowser, ANTI_THROTTLE_FLAGS } from './browser'
import { Driver } from './driver'
import { BiliUploader, parseTitle, cleanTitle, TIMEOUTS, type BatchResult, type UploadOptions, type UploadTask } from './uploader'
import { captureCoverFrames, cleanupFrames } from './frame'
import { CdpConnection, fetchBrowserWsUrl, listTargets } from './cdp'
import {
  isCdpEngine,
  resolveCdpOptions,
  DEFAULT_VISIBILITY,
  VISIBILITY_OPTIONS,
  DEFAULT_DEBUG_PORT,
  type UploadEngine,
  type UploadConfigLike,
  type ResolvedCdpOptions,
} from './config'

export {
  BiliUploader, parseTitle, cleanTitle, TIMEOUTS, captureCoverFrames, cleanupFrames,
  detectBrowser, ANTI_THROTTLE_FLAGS,
  isCdpEngine, resolveCdpOptions, DEFAULT_VISIBILITY, VISIBILITY_OPTIONS, DEFAULT_DEBUG_PORT,
}
export type { BatchResult, UploadOptions, UploadTask, UploadEngine, UploadConfigLike, ResolvedCdpOptions }
export type { PageFactory } from './uploader'
export { CdpConnection, fetchBrowserWsUrl, listTargets }

const UPLOAD_URL = 'https://member.bilibili.com/platform/upload/video/frame'

export interface RunOptions extends UploadOptions {
  /** 浏览器可执行文件，不填自动探测 Chrome → Edge */
  browserPath?: string
  /** 浏览器用户数据目录（含登录态），不填取默认 */
  userDataDir?: string
  /** profile 名，默认 Default */
  profileDirectory?: string
  /** 调试端口，默认 9333 */
  debugPort?: number
  /** 结束后是否关闭标签页 */
  closeTab?: boolean
}

/**
 * 等投稿页就绪 + 注入探针。
 *
 * 就绪判据 = 「在投稿页 + 已登录 + 视频上传入口已渲染」。
 * 注意：不能拿「标题输入框存在」当判据 —— 落地页在文件上传前本来就没有标题框，
 * 标题框是文件传上去之后才渲染的（2026-12-05 实测踩过这个坑，会必然超时）。
 */
async function waitPageReady(driver: Driver, onLog: (msg: string) => void): Promise<void> {
  onLog('等待投稿页就绪...')
  await driver.waitForOrThrow(
    async () => {
      await driver.ensureAgent()
      const p = await driver.call<{ url: string; host?: string; isLoginPage?: boolean }>('probe')
      if (p.isLoginPage) return null
      if (!(p.host || '').includes('member.bilibili.com')) return null
      // 必须等主上传入口 .bcc-upload-wrapper 渲染完成。
      // 不能用页面上一直存在的 name="buploader" 备用 input 凑数 ——
      // 它 accept 里也有 mp4，但它收文件不会触发上传（2026-12-05 踩坑）。
      const input = await driver.call<{ ok: boolean; primary?: boolean; selector?: string }>('findVideoInput', true)
      return input.ok && input.primary ? { ...p, input } : null
    },
    { timeoutMs: TIMEOUTS.pageReady, intervalMs: 500, timeoutMessage: '投稿页未就绪（未登录 B站 或 主上传入口 .bcc-upload-wrapper 未渲染）' }
  )
  const vis = await driver.pageVisibility()
  onLog(`页面状态: visibility=${vis.visibility}, focus=${vis.hasFocus}`)
}

/**
 * 跑一整批投稿。
 *
 * 策略：**每个视频单独投一个稿件**（2026-12-05 用户定调「一个一个上传」）。
 * 所以每个视频都从 openUploadPage 拿一张全新的白纸，投完就丢掉那张页面 ——
 * 复用页面是「第 2 个视频变成第 1 个稿件分P / 投出重复视频」的根源。
 *
 * 与旧方案（扩展 + autoFiles URL 参数）的对比：
 *   - 不再需要本地 HTTP 文件服务、不再需要 fetch blob
 *   - 不再需要 content script 注入、不再依赖页面可见性
 *   - 失败有截图 + 现场快照，不会静默跳过任何必填项
 */
export async function runBiliUpload(
  filePaths: string[],
  opts: RunOptions = {},
  onLog: (msg: string) => void = () => {}
): Promise<BatchResult> {
  if (!filePaths.length) throw new Error('没有待投稿的文件')

  onLog('启动浏览器（已关闭后台节流，可黑屏/最小化运行）...')
  const browser = await launchBrowser({
    executablePath: opts.browserPath,
    userDataDir: opts.userDataDir,
    profileDirectory: opts.profileDirectory,
    debugPort: opts.debugPort,
    startUrl: UPLOAD_URL,
  })
  onLog(browser.reused ? `复用已在运行的调试浏览器（端口 ${browser.port}）` : `浏览器已启动（端口 ${browser.port}）`)

  const first = await openUploadPage(browser.port, UPLOAD_URL)
  // conn / targetId 会随「换新页面」变化，收尾时要关最后一张
  let conn: CdpConnection = first.conn
  let targetId = first.targetId
  let driver = new Driver(first.conn, first.sessionId, onLog)

  /**
   * 为下一个视频要一张全新的投稿页。
   * 先关掉当前这张（投完稿它会跳走，未必还带 /platform/upload 前缀），
   * 再让 openUploadPage 清场 + 开新标签，保证任何时刻只有一个投稿页在跑。
   */
  const freshPage = async (): Promise<Driver> => {
    try { await conn.send('Target.closeTarget', { targetId }) } catch { /* 关不掉就让 openUploadPage 兜 */ }
    const next = await openUploadPage(browser.port, UPLOAD_URL)
    const nd = new Driver(next.conn, next.sessionId, onLog)
    try {
      await waitPageReady(nd, onLog)
    } catch (err) {
      // 新页面没就绪就别把连接留在外面，否则每失败一次漏一条 websocket
      try { next.conn.close() } catch { /* ignore */ }
      throw err
    }
    // 上一条连接对应的标签已经关了，这里只回收 websocket
    try { conn.close() } catch { /* ignore */ }
    conn = next.conn
    targetId = next.targetId
    driver = nd
    return nd
  }

  try {
    await waitPageReady(driver, onLog)

    const uploader = new BiliUploader(driver, opts, onLog, freshPage)
    const tasks: UploadTask[] = filePaths.map((p) => ({ path: p }))
    const result = await uploader.runBatch(tasks)

    onLog('')
    onLog(`===== 全部处理完成：成功 ${result.succeeded}/${result.total} =====`)
    for (const r of result.results) {
      onLog(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.error ? ' — ' + r.error : ''}`)
    }
    return result
  } catch (err) {
    // 批量循环之外的失败（页面未就绪、浏览器启动后页面异常等）也要留证据。
    // 之前这类失败只抛错不截图，排查时只能靠猜（2026-12-05 就是这样漏掉的）。
    const msg = (err as Error).message
    onLog(`✗ 投稿中断: ${msg}`)
    try {
      const shot = await driver.screenshot('fatal', opts.screenshotDir)
      if (shot) onLog(`现场截图: ${shot}`)
      const snap = await driver.call('snapshot')
      onLog(`页面快照: ${JSON.stringify(snap).slice(0, 500)}`)
    } catch { /* 取证失败不影响抛出原错误 */ }
    throw err
  } finally {
    if (opts.closeTab) {
      try { await conn.send('Target.closeTarget', { targetId }) } catch { /* ignore */ }
    }
    conn.close()
  }
}
