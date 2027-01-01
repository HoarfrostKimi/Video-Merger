// platformLogin.ts - 录播平台扫码登录共享纯逻辑：登录页地址、Cookie 域名过滤、关键登录凭据判断（无 Electron 依赖，可单测）

export type LoginPlatform = 'bilibili' | 'douyin' | 'huya' | 'douyu' | 'xhs' | 'tiktok'

export interface PlatformLoginSpec {
  label: string
  loginUrl: string
  /** 只采集这些域名（含子域）下的 Cookie */
  cookieDomains: string[]
  /** 登录成功的典型 Cookie 名（用于提示是否可能还没登录成功，不强制拦截） */
  authCookieNames: string[]
}

export const PLATFORM_LOGIN_SPECS: Record<LoginPlatform, PlatformLoginSpec> = {
  bilibili: {
    label: '哔哩哔哩',
    loginUrl: 'https://passport.bilibili.com/login',
    cookieDomains: ['bilibili.com'],
    authCookieNames: ['SESSDATA'],
  },
  douyin: {
    label: '抖音',
    loginUrl: 'https://www.douyin.com/',
    cookieDomains: ['douyin.com', 'douyinpic.com', 'douyinvod.com'],
    authCookieNames: ['sessionid', 'sessionid_ss'],
  },
  huya: {
    label: '虎牙',
    loginUrl: 'https://www.huya.com/',
    cookieDomains: ['huya.com'],
    authCookieNames: ['udb_unionid', 'yyuid', 'huya_uid', 'udb_uid'],
  },
  douyu: {
    label: '斗鱼',
    loginUrl: 'https://www.douyu.com/',
    cookieDomains: ['douyu.com'],
    authCookieNames: ['dy_auth', 'acf_uid', 'acf_stk', 'acf_ltkid'],
  },
  xhs: {
    label: '小红书',
    loginUrl: 'https://www.xiaohongshu.com/',
    cookieDomains: ['xiaohongshu.com'],
    authCookieNames: ['web_session'],
  },
  tiktok: {
    label: 'TikTok',
    loginUrl: 'https://www.tiktok.com/login',
    cookieDomains: ['tiktok.com'],
    authCookieNames: ['sessionid', 'sessionid_ss'],
  },
}

const LOGIN_PLATFORM_KEYS = Object.keys(PLATFORM_LOGIN_SPECS) as LoginPlatform[]

export function normalizeLoginPlatform(raw: unknown): LoginPlatform | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase()
  return (LOGIN_PLATFORM_KEYS as string[]).includes(key) ? (key as LoginPlatform) : null
}

/** Cookie 的 domain 字段可能是 ".bilibili.com"，按后缀匹配 */
export function matchCookieDomain(domain: string, suffixes: string[]): boolean {
  const d = String(domain || '').trim().replace(/^\./, '').toLowerCase()
  if (!d) return false
  return suffixes.some((s) => {
    const suffix = String(s || '').trim().replace(/^\./, '').toLowerCase()
    return suffix.length > 0 && (d === suffix || d.endsWith(`.${suffix}`))
  })
}

export interface CookieLike {
  name?: string
  value?: string
  domain?: string
}

/** 把平台域名下的 Cookie 拼成 Cookie 头字符串；返回缺失的典型登录凭据名作为提示 */
export function buildCookieHeader(cookies: CookieLike[], platform: LoginPlatform): { cookie: string; missing: string[] } {
  const spec = PLATFORM_LOGIN_SPECS[platform]
  const picked = new Map<string, string>()
  for (const c of Array.isArray(cookies) ? cookies : []) {
    if (!c || typeof c.name !== 'string' || !c.name) continue
    if (typeof c.value !== 'string' || c.value === '') continue
    if (!matchCookieDomain(String(c.domain || ''), spec.cookieDomains)) continue
    picked.set(c.name, c.value)
  }
  const missing = spec.authCookieNames.filter((n) => !picked.has(n))
  const cookie = Array.from(picked.entries()).map(([k, v]) => `${k}=${v}`).join('; ')
  return { cookie: cookie.slice(0, 16000), missing }
}

/** 登录窗口只允许 http(s) 导航，阻断 file:// 等本地协议 */
export function isAllowedLoginUrl(rawUrl: string): boolean {
  try {
    const u = new URL(String(rawUrl || ''))
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
}
