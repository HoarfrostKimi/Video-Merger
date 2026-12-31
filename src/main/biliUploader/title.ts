// title.ts - 投稿标题解析与时间参数（纯函数，无 DOM / Electron 依赖，供 uploader.ts 与单测共用）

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
