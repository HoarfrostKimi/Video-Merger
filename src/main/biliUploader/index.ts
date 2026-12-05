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
 * 策略：**每个视频单独投一个稿件，全程只用一个投稿页**（2026-12-05 用户定调
 * 「就在一个页面就行」「一个一个投不需要删除」）。
 * 上一个稿件投完后，在同一个标签页里导航回上传页拿一张白纸，
 * 不新开标签、也不关标签 —— 关掉最后一个标签会让 Chrome 直接退出，连 CDP 一起没了。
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

  // 浏览器进程退出要**立刻**打进日志：否则 App 侧只会看到「连接断开」，不知道是谁退的。
  // 2026-12-05 事故：浏览器在第 2 个 P 加进去后干净退出（exited_cleanly=true，无崩溃转储），
  // 而旧代码把连接异常吞掉静默轮询 30 分钟，用户只看到「上传永远无法完成」。
  if (browser.process) {
    browser.process.on('exit', (code, signal) => {
      onLog(
        `⚠ 浏览器进程已退出（code=${code}${signal ? `, signal=${signal}` : ''}）—— ` +
          '投稿无法继续。常见原因：浏览器窗口被关闭、或最后一个标签被关导致 Chrome 自行退出。' +
          '请重新发起投稿，上传期间不要关闭浏览器窗口（可以最小化/黑屏）'
      )
    })
  }

  const first = await openUploadPage(browser.port, UPLOAD_URL, onLog)
  let conn = first.conn
  let sessionId = first.sessionId
  let targetId = first.targetId
  let driver = new Driver(conn, sessionId, onLog)

  /**
   * 换一张全新的投稿页（第 2 个视频起每个视频都要）。
   *
   * 每个视频各投一个稿件（2026-12-05 用户定调），所以上一个稿件投完必须拿一张白纸：
   * 关掉旧标签 + openUploadPage（新建标签 + 清 B站 本地未完成任务 + 导航）。
   * 关标签不会让浏览器退出 —— launchBrowser 已打开 background_mode。
   */
  const freshPage = async (): Promise<Driver> => {
    try { await conn.send('Target.closeTarget', { targetId }) } catch { /* 关不掉就算了 */ }
    try { conn.close() } catch { /* ignore */ }
    const next = await openUploadPage(browser.port, UPLOAD_URL, onLog)
    conn = next.conn
    sessionId = next.sessionId
    targetId = next.targetId
    driver = new Driver(conn, sessionId, onLog)
    await waitPageReady(driver, onLog)
    return driver
  }

  try {
    await waitPageReady(driver, onLog)

    // 每个视频各自一个稿件：第 1 个用当前页，第 2 个起由 freshPage 换新页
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
