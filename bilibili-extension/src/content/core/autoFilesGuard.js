// core/autoFilesGuard.js - autoFiles 自动投稿 URL 来源与令牌格式校验（纯函数，可单测）
// 只接受本 App fileServer 签发的 http://127.0.0.1:<port> 链接（带随机 fileId / 下载 token / 批次 doneToken），
// 拒绝公网或内网其他地址，杜绝「恶意链接借扩展用受害者 B 站账号强制上传攻击者文件」。

const HEX_RE = (n) => new RegExp(`^[0-9a-f]{${n}}$`)
const FILE_ID_RE = HEX_RE(32) // randomBytes(16)
const DOWNLOAD_TOKEN_RE = HEX_RE(48) // randomBytes(24)
const DONE_TOKEN_RE = HEX_RE(64) // randomBytes(32)
const MAX_AUTO_FILES = 200

/**
 * @param {unknown} autoFilesParam URL 查询参数 autoFiles 解码后的原始字符串
 * @returns {{ ok: true, fileUrls: string[], origin: string, doneToken: string } | { ok: false, reason: string }}
 */
export function parseAndValidateAutoFiles(autoFilesParam) {
  if (typeof autoFilesParam !== 'string' || !autoFilesParam.trim()) {
    return { ok: false, reason: 'autoFiles 参数为空' }
  }
  const rawList = autoFilesParam.split(',').map((u) => u.trim()).filter(Boolean)
  if (!rawList.length || rawList.length > MAX_AUTO_FILES) {
    return { ok: false, reason: `文件数量不合法（1~${MAX_AUTO_FILES}）` }
  }

  let origin = ''
  let doneToken = ''
  const fileUrls = []

  for (const raw of rawList) {
    let u
    try {
      u = new URL(raw)
    } catch {
      return { ok: false, reason: '包含无法解析的 URL' }
    }
    if (u.protocol !== 'http:') return { ok: false, reason: '只允许 http 协议的本地文件服务地址' }
    if (u.hostname !== '127.0.0.1') return { ok: false, reason: '文件地址主机必须是 127.0.0.1' }
    if (u.username || u.password) return { ok: false, reason: 'URL 不允许包含用户名或密码' }
    const port = Number(u.port)
    if (!u.port || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, reason: '本地文件服务端口不合法' }
    }
    const fileId = u.searchParams.get('fileId') || ''
    const token = u.searchParams.get('token') || ''
    const batchToken = u.searchParams.get('doneToken') || ''
    if (!FILE_ID_RE.test(fileId) || !DOWNLOAD_TOKEN_RE.test(token) || !DONE_TOKEN_RE.test(batchToken)) {
      return { ok: false, reason: '缺少有效的随机文件 ID 或访问令牌' }
    }
    if (!origin) {
      origin = u.origin
      doneToken = batchToken
    } else if (u.origin !== origin || batchToken !== doneToken) {
      return { ok: false, reason: '同一批次的所有文件地址必须属于同一服务端口与批次令牌' }
    }
    fileUrls.push(u.href)
  }

  return { ok: true, fileUrls, origin, doneToken }
}

/** 从下载 URL 提取安全的文件名（去路径分隔符与控制字符、限长） */
export function extractSafeFileName(fileUrl, index = 0) {
  const fallback = `video_${index + 1}.mp4`
  try {
    const raw = new URL(fileUrl).searchParams.get('name') || ''
    const clean = raw
      .replace(/[\\/]/g, '_')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
      .trim()
      .slice(0, 180)
    return clean || fallback
  } catch {
    return fallback
  }
}
