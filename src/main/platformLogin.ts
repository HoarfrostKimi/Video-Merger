// platformLogin.ts - 录播平台扫码登录：打开独立登录窗口（独立持久化 partition），登录后读取该平台 Cookie 给录制设置
import { BrowserWindow, session } from 'electron'
import {
  PLATFORM_LOGIN_SPECS,
  buildCookieHeader,
  isAllowedLoginUrl,
  type LoginPlatform,
} from '../shared/platformLogin'

const loginWindows = new Map<LoginPlatform, BrowserWindow>()

function partitionFor(platform: LoginPlatform): string {
  return `persist:vm-platform-login-${platform}`
}

export interface PlatformLoginFinishResult {
  ok: boolean
  cookie?: string
  missing?: string[]
  message?: string
}

/** 打开某平台的登录窗口（单例）：窗口使用独立 partition，不影响主窗口会话 */
export function startPlatformLogin(platform: LoginPlatform, parent: BrowserWindow | null): { ok: boolean } {
  const existing = loginWindows.get(platform)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return { ok: true }
  }
  const spec = PLATFORM_LOGIN_SPECS[platform]
  const win = new BrowserWindow({
    width: 480,
    height: 760,
    minWidth: 380,
    minHeight: 520,
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    show: false,
    title: `${spec.label} 扫码登录`,
    backgroundColor: '#ffffff',
    webPreferences: {
      partition: partitionFor(platform),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  loginWindows.set(platform, win)
  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show()
  })
  win.on('closed', () => {
    if (loginWindows.get(platform) === win) loginWindows.delete(platform)
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedLoginUrl(url)) event.preventDefault()
  })
  void win.loadURL(spec.loginUrl).catch(() => { /* 加载失败由窗口自身展示，用户可手动刷新/重试 */ })
  return { ok: true }
}

/** 读取登录窗口里的 Cookie 并（默认）关闭登录窗口；没读到任何 Cookie 时返回 ok:false 以便提示 */
export async function finishPlatformLogin(platform: LoginPlatform, opts: { close?: boolean } = {}): Promise<PlatformLoginFinishResult> {
  const ses = session.fromPartition(partitionFor(platform))
  const cookies = await ses.cookies.get({})
  const { cookie, missing } = buildCookieHeader(cookies, platform)
  if (!cookie) {
    return { ok: false, message: '还没有读取到该平台的 Cookie，请先在登录窗口里完成扫码登录' }
  }
  if (opts.close !== false) closePlatformLogin(platform)
  return { ok: true, cookie, missing }
}

/** 关闭某平台的登录窗口（不读取 Cookie） */
export function closePlatformLogin(platform: LoginPlatform): void {
  const win = loginWindows.get(platform)
  loginWindows.delete(platform)
  if (win && !win.isDestroyed()) {
    try { win.destroy() } catch { /* ignore */ }
  }
}

/** 退出应用时关闭所有还开着的登录窗口 */
export function closeAllPlatformLogins(): void {
  for (const win of loginWindows.values()) {
    if (win && !win.isDestroyed()) {
      try { win.destroy() } catch { /* ignore */ }
    }
  }
  loginWindows.clear()
}
