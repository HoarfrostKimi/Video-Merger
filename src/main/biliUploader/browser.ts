// browser.ts - 启动 / 接管已登录的 Chrome·Edge，并关闭后台节流
//
// 关键点（解决「黑屏就停止投稿」的根因）：
//   1. --disable-background-timer-throttling / --disable-renderer-backgrounding
//      / --disable-backgrounding-occluded-windows / --disable-features=IntensiveWakeUpThrottling
//      → 页面被遮挡、最小化、显示器关闭时，timer 与渲染都不再降频
//   2. 不加 --enable-automation、不用 headless：保留真实浏览器指纹，降低风控风险
//   3. 用 --remote-debugging-port 让 App 以 CDP 接管页面

import { spawn, type ChildProcess } from 'child_process'
import { existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { CdpConnection, fetchBrowserWsUrl, listTargets, type CdpTarget } from './cdp'

export interface BrowserLaunchOptions {
  /** 首选浏览器可执行文件；不填则自动探测 */
  executablePath?: string
  /** Chrome/Edge 用户数据目录（含登录态）；不填则按浏览器类型取默认 */
  userDataDir?: string
  /** profile 名，默认 Default */
  profileDirectory?: string
  /** 远程调试端口，默认 9333 */
  debugPort?: number
  /** 窗口初始 URL */
  startUrl?: string
  /** 是否复用已在运行的调试端口（默认 true） */
  reuseExisting?: boolean
}

export interface LaunchedBrowser {
  exePath: string
  port: number
  process: ChildProcess | null
  /** true = 复用了已经在跑的浏览器（没有新起进程） */
  reused: boolean
}

const CANDIDATES: Array<{ name: string; exe: string[]; userDataDir: string }> = [
  {
    name: 'Chrome',
    exe: [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      join(homedir(), 'AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'),
    ],
    userDataDir: join(homedir(), 'AppData\\Local\\Google\\Chrome\\User Data'),
  },
  {
    name: 'Edge',
    exe: [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ],
    userDataDir: join(homedir(), 'AppData\\Local\\Microsoft\\Edge\\User Data'),
  },
]

/** 探测可用的 Chromium 内核浏览器 */
export function detectBrowser(preferred?: string): { name: string; exePath: string; userDataDir: string } | null {
  if (preferred && existsSync(preferred)) {
    const match = CANDIDATES.find((c) => c.exe.some((p) => p.toLowerCase() === preferred.toLowerCase()))
    return {
      name: match?.name ?? 'Custom',
      exePath: preferred,
      userDataDir: match?.userDataDir ?? join(homedir(), 'AppData\\Local\\Google\\Chrome\\User Data'),
    }
  }
  for (const c of CANDIDATES) {
    const exePath = c.exe.find((p) => existsSync(p))
    if (exePath) return { name: c.name, exePath, userDataDir: c.userDataDir }
  }
  return null
}

/** 关闭后台节流 / 后台渲染降频的启动参数（核心） */
export const ANTI_THROTTLE_FLAGS = [
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-features=IntensiveWakeUpThrottling,Translate,MediaRouter',
  '--disable-background-networking',
  '--disable-ipc-flooding-protection',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-session-crashed-bubble',
  '--restore-last-session=false',
]

/** 探测端口上是否已有可用的调试浏览器 */
export async function isDebugPortAlive(port: number): Promise<boolean> {
  try {
    await fetchBrowserWsUrl(port, 2000)
    return true
  } catch {
    return false
  }
}

/**
 * 启动（或复用）一个带调试端口的浏览器实例。
 * 注意：Chrome/Edge 同一 user-data-dir 只能有一个实例在跑。
 * 如果用户的浏览器已经开着且不是调试模式，这里会启动失败 —— 需提示用户先关掉浏览器，
 * 或改用独立 user-data-dir（但会丢登录态）。
 */
export async function launchBrowser(opts: BrowserLaunchOptions = {}): Promise<LaunchedBrowser> {
  const port = opts.debugPort ?? 9333
  const reuse = opts.reuseExisting !== false

  if (reuse && (await isDebugPortAlive(port))) {
    return { exePath: '', port, process: null, reused: true }
  }

  const detected = detectBrowser(opts.executablePath)
  if (!detected) {
    throw new Error('未找到 Chrome 或 Edge，请手动指定浏览器路径')
  }

  const userDataDir = opts.userDataDir || detected.userDataDir
  const profileDirectory = opts.profileDirectory || 'Default'

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    `--profile-directory=${profileDirectory}`,
    ...ANTI_THROTTLE_FLAGS,
    opts.startUrl || 'about:blank',
  ]

  const child = spawn(detected.exePath, args, {
    detached: false,
    stdio: 'ignore',
    windowsHide: false,
  })
  child.unref()

  // 等待调试端口就绪（浏览器冷启动可能需要几秒）
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    if (await isDebugPortAlive(port)) {
      return { exePath: detected.exePath, port, process: child, reused: false }
    }
    if (child.exitCode !== null) {
      throw new Error(
        `浏览器启动后立即退出（code=${child.exitCode}）。` +
        '常见原因：同目录的浏览器已在运行（同一 user-data-dir 只能有一个实例）。请先关闭所有浏览器窗口再试。'
      )
    }
    await new Promise((r) => setTimeout(r, 400))
  }

  try { child.kill() } catch { /* ignore */ }
  throw new Error(
    `等待浏览器调试端口 ${port} 超时（30s）。` +
    '若浏览器已在运行，请先全部关闭后重试 —— Chrome/Edge 不允许同一用户目录启动两个实例。'
  )
}

/** 建立 CDP 连接并打开/复用一个投稿页 target */
export async function openUploadPage(
  port: number,
  url: string
): Promise<{ conn: CdpConnection; sessionId: string; targetId: string }> {
  const wsUrl = await fetchBrowserWsUrl(port)
  const conn = await CdpConnection.connect(wsUrl)

  // 每次都开**新标签**，并关掉所有旧投稿页标签。
  //
  // 不能复用旧标签：B站 会把「未上传完的任务」留在页面状态里，
  // Page.reload 之后它们会原样恢复（2026-12-05 实测：reload 后仍是 1 张卡片）。
  // 只有全新的标签页才是真正的 0 卡片 —— 实测新标签恒为 0。
  // 顺带解决「同时存在两个投稿页」：旧标签全部关掉，CDP 只会接管自己新建的那个。
  //
  // ⚠ 顺序与保底标签（2026-12-05 事故后加）：
  //   1) **先建新标签，再关旧标签** —— 先关后建会有一瞬间页面数为 0，
  //      Chrome 在最后一个标签被关时会直接退出（干净退出，profile 里 exited_cleanly=true），
  //      CDP 连接随之消失，App 侧表现为「上传永远无法完成」。
  //   2) 额外常驻一个 about:blank 保底标签：即使投稿页被 B站 自己 window.close() 掉，
  //      浏览器也不会整体退出，App 还能感知到「页面没了」并明确报错，而不是静默卡死。
  const created = await conn.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
  const targetId = created.targetId
  await conn.send('Target.createTarget', { url: 'about:blank' }).catch(() => { /* 建不了保底标签也不致命 */ })

  let targets: CdpTarget[] = []
  try { targets = await listTargets(port) } catch { /* 忽略，直接用刚建好的新标签 */ }
  for (const t of targets) {
    if (t.type !== 'page' || !t.url.includes('member.bilibili.com/platform/upload')) continue
    if (t.id === targetId) continue
    await conn.send('Target.closeTarget', { targetId: t.id }).catch(() => { /* 关不掉就算了 */ })
  }

  const { sessionId } = await conn.send<{ sessionId: string }>('Target.attachToTarget', {
    targetId,
    flatten: true,
  })

  // 页面域与运行时域
  await conn.send('Page.enable', {}, sessionId)
  await conn.send('Runtime.enable', {}, sessionId)
  await conn.send('DOM.enable', {}, sessionId)
  await conn.send('Network.enable', {}, sessionId)

  // 页面永远视为可见/聚焦 —— 配合启动参数彻底关掉节流
  await conn.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch(() => { /* 旧版本不支持则忽略 */ })
  await conn.send('Page.setWebLifecycleState', { state: 'active' }, sessionId).catch(() => { /* 同上 */ })

  // 清掉 B站 存在本地浏览器里的「未完成上传任务」。
  //
  // 2026-12-05 13:00 实测：这些任务会在页面打开后**延迟几十秒**才被恢复出来，
  // 而且会反复恢复。表现就是——表单刚就绪时只有 1 张卡片（校验通过），
  // 等设完声明/可见范围/封面，卡片已经变成 3 张，投稿就会投出 3 个一模一样的视频。
  // 开新标签也挡不住（它是从 profile 里恢复的），只能从存储层清掉。
  //
  // 只清 indexeddb + local_storage，不动 cookies —— 登录态（SESSDATA）在 cookie 里，不受影响。
  await conn
    .send('Storage.clearDataForOrigin', {
      origin: 'https://member.bilibili.com',
      storageTypes: 'indexeddb,local_storage',
    }, sessionId)
    .catch(() => { /* 个别内核/版本不支持，降级为不清，靠后面的卡片数校验兜底 */ })

  await conn.send('Page.navigate', { url }, sessionId)

  return { conn, sessionId, targetId }
}
