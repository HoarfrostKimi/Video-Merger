// browser.ts - 启动 / 接管已登录的 Chrome·Edge，并关闭后台节流
//
// 关键点（解决「黑屏就停止投稿」的根因）：
//   1. --disable-background-timer-throttling / --disable-renderer-backgrounding
//      / --disable-backgrounding-occluded-windows / --disable-features=IntensiveWakeUpThrottling
//      → 页面被遮挡、最小化、显示器关闭时，timer 与渲染都不再降频
//   2. 不加 --enable-automation、不用 headless：保留真实浏览器指纹，降低风控风险
//   3. 用 --remote-debugging-port 让 App 以 CDP 接管页面

import { spawn, execFile, type ChildProcess } from 'child_process'
import { existsSync, statSync, unlinkSync, renameSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { CdpConnection, fetchBrowserWsUrl, fetchBrowserVersion, listTargets, type CdpTarget } from './cdp'
import { enableBackgroundMode } from './browserState'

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
  /** App 的 userData 根目录：仅用于核对 bili-profile 归属（修改 Local State 安全门） */
  appUserDataRoot?: string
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
    const info = await fetchBrowserVersion(port, 2000)
    // 校验确实是 Chromium 系浏览器（而非本地伪造 JSON 的其他服务占用端口）
    return /Chrome|Chromium|Edg/i.test(info.browser)
  } catch {
    return false
  }
}

/** 只在本轮新启动的浏览器失败/超时时调用：终止该次进程树（绝不碰用户复用的浏览器） */
function killFailedNewBrowser(child: ChildProcess): void {
  try { child.kill() } catch { /* ignore */ }
  if (process.platform === 'win32' && child.pid) {
    try { execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {}) } catch { /* ignore */ }
  }
}

/** 纯函数：校验库级启动参数（拒绝 -- 开头的 startUrl 参数注入与非法端口/profile） */
export function validateLaunchParams(opts: BrowserLaunchOptions): { port: number; profileDirectory: string; startUrl: string } {
  const port = opts.debugPort ?? 9333
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`非法调试端口: ${port}`)
  const rawProfile = opts.profileDirectory || 'Default'
  const profileDirectory = /^[A-Za-z0-9 _-]{1,64}$/.test(rawProfile) && !rawProfile.startsWith('-') ? rawProfile : 'Default'
  const startUrl = opts.startUrl || 'about:blank'
  if (startUrl.startsWith('-')) throw new Error(`非法 startUrl（疑似参数注入）: ${startUrl}`)
  if (startUrl !== 'about:blank' && !/^https?:\/\//i.test(startUrl)) {
    throw new Error(`不支持的 startUrl 协议（仅允许 about:blank 或 http/https）: ${startUrl}`)
  }
  return { port, profileDirectory, startUrl }
}

export { enableBackgroundMode } from './browserState'

/**
 * 启动（或复用）一个带调试端口的浏览器实例。
 * 注意：Chrome/Edge 同一 user-data-dir 只能有一个实例在跑。
 * 如果用户的浏览器已经开着且不是调试模式，这里会启动失败 —— 需提示用户先关掉浏览器，
 * 或改用独立 user-data-dir（但会丢登录态）。
 */
export async function launchBrowser(opts: BrowserLaunchOptions = {}): Promise<LaunchedBrowser> {
  const { port, profileDirectory, startUrl } = validateLaunchParams(opts)
  const reuse = opts.reuseExisting !== false

  if (reuse && (await isDebugPortAlive(port))) {
    return { exePath: '', port, process: null, reused: true }
  }

  const detected = detectBrowser(opts.executablePath)
  if (!detected) {
    throw new Error('未找到 Chrome 或 Edge，请手动指定浏览器路径')
  }

  const userDataDir = opts.userDataDir || detected.userDataDir
  // 关键：只允许改 App 自有 <userData>/bili-profile 的 Local State（保护日常浏览器密钥）
  enableBackgroundMode(userDataDir, opts.appUserDataRoot)

  // chrome_debug.log 无轮转问题：新实例启动前超过 10MB 滚动为 .1（只保留 1 份旧日志）
  const logFilePath = join(userDataDir, 'chrome_debug.log')
  try {
    if (existsSync(logFilePath) && statSync(logFilePath).size > 10 * 1024 * 1024) {
      if (existsSync(logFilePath + '.1')) unlinkSync(logFilePath + '.1')
      renameSync(logFilePath, logFilePath + '.1')
    }
  } catch { /* 日志轮替失败不阻断启动 */ }

  const args = [
    `--remote-debugging-port=${port}`,
    `--remote-debugging-address=127.0.0.1`,
    `--user-data-dir=${userDataDir}`,
    `--profile-directory=${profileDirectory}`,
    // 打开 Chrome 自己的日志，浏览器异常退出时能查到原因（写到 <userDataDir>/chrome_debug.log）
    '--enable-logging',
    `--log-file=${logFilePath}`,
    ...ANTI_THROTTLE_FLAGS,
    startUrl,
  ]

  // detached 必须为 true。
  //
  // 2026-12-05 用户反馈「关掉合并软件，正在投稿的浏览器也跟着关了」，实测复现：
  // 用 detached: false 启动 chrome，父进程（App 主进程）一退出，chrome 立刻消失
  // （父子同在一个进程组 / 随父进程回收）；改成 detached: true 后父进程退出，
  // chrome 依然活着、调试端口照样可连（node 与 Electron 两种父进程都验证过）。
  //
  // 这一点对投稿流程是硬要求：点了「立即投稿」之后，B站 要等视频传完才真正提交，
  // 这段时间 App 被关掉是常事 —— 浏览器必须自己把上传跑完，不能被 App 带走。
  const child = spawn(detected.exePath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  })
  // 必须先监听 error 再 unref：ENOENT/杀软拦截异步 error 不再成为未监听 EventEmitter 错误
  const spawnErrRef: { current: Error | null } = { current: null }
  child.on('error', (err) => { spawnErrRef.current = err })
  child.unref()

  // 等待调试端口就绪（浏览器冷启动可能需要几秒）
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const spawnErr = spawnErrRef.current
    if (spawnErr) {
      killFailedNewBrowser(child)
      throw new Error(`浏览器进程启动失败: ${spawnErr.message}`)
    }
    if (await isDebugPortAlive(port)) {
      return { exePath: detected.exePath, port, process: child, reused: false }
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      killFailedNewBrowser(child)
      throw new Error(
        `浏览器启动后立即退出（code=${child.exitCode}, signal=${child.signalCode}）。` +
        '常见原因：同目录的浏览器已在运行（同一 user-data-dir 只能有一个实例）。请先关闭所有浏览器窗口再试。'
      )
    }
    await new Promise((r) => setTimeout(r, 400))
  }

  killFailedNewBrowser(child)
  throw new Error(
    `等待浏览器调试端口 ${port} 超时（30s）。` +
    '若浏览器已在运行，请先全部关闭后重试 —— Chrome/Edge 不允许同一用户目录启动两个实例。'
  )
}

/**
 * 「空白 / 新标签页」判定 —— 这种标签不承载任何上传任务，可以放心关掉。
 *
 * 2026-12-07：用户反馈「投稿一次打开好几个一样的网页」。根因之一就是
 * launchBrowser 启动浏览器时自带一个落地页标签，而真正干活的标签是
 * openUploadPage 里另建的 —— 于是冷启动固定 2 个页面。
 */
function isBlankTabUrl(url: string): boolean {
  const u = (url || '').trim().toLowerCase()
  if (!u) return true
  return (
    u.startsWith('about:blank') ||
    u.startsWith('chrome://newtab') ||
    u.startsWith('edge://newtab') ||
    u.startsWith('chrome-search://') ||
    u.startsWith('chrome://blank')
  )
}

/** 旧投稿页的现场状态（只读探针，不注入任何 agent，不改动页面） */
interface OldTabState {
  url: string
  cards: number
  uploading: number
  waiting: number
  failed: number
  waitAuto: boolean
  submitting: boolean
  landed: boolean
  /** 页面有没有「点击上传 / 拖拽到此区域」这类干净上传首页文案（用于区分真空白/读不到正文） */
  hasUploadPrompt?: boolean
  error?: string
}

/**
 * 只读探针：读某个旧标签的卡片数 / 上传状态 / 是否还在等自动提交。
 *
 * 用独立的 Runtime.evaluate（不 enable 任何域、不注入 pageAgent），
 * 对正在上传的页面零干扰；读不到就返回 null，由调用方保守保留。
 */
const INSPECT_TAB_EXPR = `(() => {
  try {
    var body = document.body
    var inner = (body && body.innerText) || ''
    // 后台/被遮挡标签的 innerText 可能为空，退回到 textContent（不依赖渲染），避免把在传页面误判成"空闲"
    var txt = inner || (body && body.textContent) || ''
    var flat = txt.replace(/\\s+/g, '')
    var cards = document.querySelectorAll('.task')
    if (cards.length === 0 && !flat) return { error: 'empty-body' }
    var out = {
      url: location.href || '', cards: cards.length,
      uploading: 0, waiting: 0, failed: 0,
      waitAuto: false, submitting: false, landed: false,
      hasUploadPrompt: false
    }
    for (var i = 0; i < cards.length; i++) {
      var t = (cards[i].textContent || '').replace(/\\s+/g, '')
      var raw = (cards[i].innerText || cards[i].textContent || '').replace(/\\s+/g, ' ').trim()
      var pct = /(\\d{1,3})\\s*%/.test(raw)
      if (/上传失败|失败/.test(t)) out.failed++
      else if (t.indexOf('上传中') >= 0 || pct) out.uploading++
      else if (t.indexOf('等待上传') >= 0 || t.indexOf('排队') >= 0) out.waiting++
    }
    out.waitAuto = /等待视频上传.{0,10}自动提交/.test(flat) || /取消自动提交/.test(flat)
    out.submitting = /投稿中|正在提交/.test(txt)
    // 成功提示判定排除「卡片仍在页面」的情况，避免卡片标题文字含「投稿成功」把在传页误判为已落地
    out.landed = cards.length === 0 && /投稿成功|投递成功|投稿完成|投递完成|稿件已提交|提交成功/.test(flat)
    // 干净上传首页的特征文案（空白页/加载中都没有）；同时排除任何在传痕迹
    out.hasUploadPrompt = /点击上传|将视频拖拽到此区域/.test(flat) &&
      !/上传中|等待视频|自动提交|取消自动提交|\\d{1,3}%/.test(flat)
    return out
  } catch (e) {
    return { error: String(e) }
  }
})()`

async function inspectUploadTab(conn: CdpConnection, targetId: string): Promise<OldTabState | null> {
  let sessionId = ''
  try {
    const attached = await conn.send<{ sessionId: string }>(
      'Target.attachToTarget',
      { targetId, flatten: true },
      undefined,
      8000
    )
    sessionId = attached.sessionId
    const res = await conn.send<{ result?: { value?: OldTabState } }>(
      'Runtime.evaluate',
      { expression: INSPECT_TAB_EXPR, returnByValue: true, timeout: 5000 },
      sessionId,
      8000
    )
    const v = res?.result?.value
    if (!v || typeof v !== 'object') return null
    if (v.error) return null
    return v
  } catch {
    return null
  } finally {
    if (sessionId) {
      try { await conn.send('Target.detachFromTarget', { sessionId }, undefined, 3000) } catch { /* ignore */ }
    }
  }
}

/**
 * 旧投稿页能不能关。
 *
 * 保守原则：只有「确定没有任何东西会因为我关掉它而丢」才关 ——
 *   - 已投稿完成（页面出现成功提示且无卡片）→ 关
 *   - 只是干净的「点击上传」首页、没有任何在传/等待/自动提交痕迹 → 关
 *   - 还在传 / 还在排队 / 还在等自动提交 / 读不到正文 / 页面文案不像干净首页 → 一律保留
 * 2026-12-30 事故：一个「等待视频上传完后会自动提交」页被误判成空闲关掉，直接取消了在传视频的自动投稿。
 * 因此现在读不到正文直接返回 null（保留），「空闲」也不再作为关闭理由。
 */
export function decideOldUploadTab(st: OldTabState | null): { close: boolean; reason: string } {
  if (!st) return { close: false, reason: '读不到页面状态，保守保留' }
  if (st.uploading > 0 || st.waiting > 0) {
    return { close: false, reason: `还有视频在传（上传中 ${st.uploading} / 排队 ${st.waiting}）` }
  }
  if (st.submitting) return { close: false, reason: '正在提交中' }
  if (st.waitAuto) return { close: false, reason: '等待视频上传完后自动提交' }
  if (st.landed && st.cards === 0) return { close: true, reason: '已投稿完成' }
  if (st.cards > 0) return { close: false, reason: `还有 ${st.cards} 个视频卡片未提交` }
  if (!st.hasUploadPrompt) return { close: false, reason: '正文为空或不像干净上传首页，保守保留' }
  return { close: true, reason: '干净的「点击上传」首页' }
}

/** 建立 CDP 连接并打开/复用一个投稿页 target */
export async function openUploadPage(
  port: number,
  url: string,
  onLog: (msg: string) => void = () => {},
  keepExistingUploadTabs = false
): Promise<{ conn: CdpConnection; sessionId: string; targetId: string }> {
  const wsUrl = await fetchBrowserWsUrl(port)
  const conn = await CdpConnection.connect(wsUrl)
  let createdTargetId: string | null = null

  try {
  // 诊断：记录「哪个标签被关 / 崩溃」，浏览器整体退出前能看出是谁动的手
  // （2026-12-05 两次事故都是加完第 2 个 P 后 Chrome 干净退出，一直没拿到原因）
  await conn.send('Target.setDiscoverTargets', { discover: true }).catch(() => { /* 不支持就少一条诊断 */ })
  const known = new Map<string, string>()
  conn.on('Target.targetCreated', (p: { targetInfo?: { targetId?: string; type?: string; url?: string } } | undefined) => {
    const t = p?.targetInfo
    if (t?.targetId) known.set(t.targetId, `${t.type} ${t.url || ''}`.slice(0, 120))
  })
  conn.on('Target.targetDestroyed', (p: { targetId?: string } | undefined) => {
    const id = p?.targetId
    if (!id) return
    const what = known.get(id) || ''
    known.delete(id)
    // B站 页面自己会起/收 worker、service_worker 之类的非页面 target，
    // 它们生灭是正常现象（2026-12-05 日志里刷了两条「标签被关闭: worker」把人吓到了）。
    // 只有**页面**标签被关才值得报警。
    if (what && !/^page\b/.test(what)) return
    onLog(`⚠ 标签被关闭: ${what || id}`)
  })
  conn.on('Inspector.targetCrashed', () => onLog('⚠ 投稿页崩溃（Inspector.targetCrashed）'))
  conn.on('Inspector.detached', (p: { reason?: string } | undefined) => onLog(`⚠ 会话被剥离（Inspector.detached: ${p?.reason || '未知'}）`))

  // 每次都开**新标签**，并关掉所有旧投稿页标签。
  //
  // 不能复用旧标签：B站 会把「未上传完的任务」留在页面状态里，
  // Page.reload 之后它们会原样恢复（2026-12-05 实测：reload 后仍是 1 张卡片）。
  // 只有全新的标签页才是真正的 0 卡片 —— 实测新标签恒为 0。
  // 顺带解决「同时存在两个投稿页」：旧标签全部关掉，CDP 只会接管自己新建的那个。
  //
  // ⚠ 顺序（2026-12-05 事故后改）：**先建新标签，再关旧标签** —— 先关后建会有一瞬间页面数为 0，
  // Chrome 在最后一个标签被关时会直接退出（干净退出，profile 里 exited_cleanly=true），
  // CDP 连接随之消失，App 侧表现为「上传永远无法完成」。
  // 不再多开一个保底标签（用户明确不接受多一个页面）：改为 launchBrowser 里打开
  // background_mode，窗口/标签全关也只缩到托盘，浏览器不会整体退出。
  const created = await conn.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
  const targetId = created.targetId
  createdTargetId = targetId

  // keepExistingUploadTabs = true 时**不关还在干活的旧投稿页**：
  // 2026-12-05 用户要求「点完投稿就继续下一个视频」，而点了「立即投稿」之后
  // B站 是「等视频传完后自动提交」—— 关掉那个页面就等于取消自动投稿。
  // 所以还在传 / 还在等自动提交的旧标签一律留着。
  //
  // 2026-12-07 修正「投稿一次开好几个一样网页」：以前这里一刀切「什么都不关」，
  // 于是空白落地页 + 上一轮遗留的空闲投稿页会跨轮次无限累积（2 个、4 个……）。
  // 现在改成「按状态回收」：空白标签直接关；旧投稿页先只读探针看一眼，
  // 确认没有任何在传 / 待提交任务才关，读不到状态就保守保留。
  {
    let targets: CdpTarget[] = []
    try { targets = await listTargets(port) } catch { /* 忽略，直接用刚建好的新标签 */ }

    for (const t of targets) {
      if (t.type !== 'page' || t.id === targetId) continue
      const url = t.url || ''

      // 1) 空白 / 新标签页：什么都不承载，直接关
      if (isBlankTabUrl(url)) {
        await conn.send('Target.closeTarget', { targetId: t.id }).catch(() => { /* 关不掉就算了 */ })
        onLog('已关闭多余的空白标签页')
        continue
      }

      // 2) 只管 B站 投稿相关页面，别的页面（用户自己开的）一律不动
      if (!url.includes('member.bilibili.com/platform/upload')) continue

      // 3) keepExistingUploadTabs = false：老行为，旧投稿页全关
      if (!keepExistingUploadTabs) {
        await conn.send('Target.closeTarget', { targetId: t.id }).catch(() => { /* 关不掉就算了 */ })
        continue
      }

      // 4) keepExistingUploadTabs = true：只回收「已经空闲」的旧投稿页
      const st = await inspectUploadTab(conn, t.id)
      const decision = decideOldUploadTab(st)
      if (decision.close) {
        const closed = await conn.send('Target.closeTarget', { targetId: t.id }).catch(() => null)
        if (closed) onLog(`已关闭空闲的旧投稿页（${decision.reason}）`)
      } else {
        onLog(`保留旧投稿页：${decision.reason}`)
      }
    }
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

  // 不再对 https://member.bilibili.com 整个 origin 执行 Storage.clearDataForOrigin：
  // 那会抹掉本批次明确要保留（keepExistingUploadTabs=true）的旧投稿标签的共享草稿/本地缓存。
  // 后续防重复卡片的防线（见 pageAgent 2026-12-05 实测纠正与 driver.setFileToInput）：
  //   1) 视频上传只走真 file chooser（isTrusted change），严禁伪造 change 重复入队；
  //   2) uploader 上传前与投稿前 dismissDraftRecovery（点「不用了」）+ assertCardCount 硬断言兜底。
  await conn.send('Page.navigate', { url }, sessionId)

  return { conn, sessionId, targetId }
  } catch (err) {
    // 中途失败必须回收新建的未交付标签和浏览器级 WS 连接，避免泄漏窗口/CDP 连接
    if (createdTargetId) {
      try { await conn.send('Target.closeTarget', { targetId: createdTargetId }, undefined, 3000) } catch { /* ignore */ }
    }
    try { conn.close() } catch { /* ignore */ }
    throw err
  }
}
