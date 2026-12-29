// scripts/lib/changelogCore.mjs - CHANGELOG.md 结构校验与 Unreleased 自动归档纯函数（供 check-docs 与 release 共用）

const UNRELEASED_RE = /^## \[Unreleased\]\s*$/m

/** 去掉 HTML 注释后的有效内容行 */
function contentLines(block) {
  return block
    .replace(/<!--[\s\S]*?-->/g, '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0)
}

/**
 * 校验 CHANGELOG 结构：
 * - 必须有且仅有一个 `## [Unreleased]`，且在第一个版本小节之前；
 * - 其余 `## ` 标题必须是 `## [vX.Y.Z] - YYYY-MM-DD` 或 `## YYYY-MM-DD...` 日期格式；
 * - 每个已归档版本小节下至少有一条 `- ` 记录（不允许空版本小节）。
 */
export function validateChangelogStructure(md) {
  const errors = []
  const text = String(md || '')
  const matches = [...text.matchAll(/^## .+$/gm)]
  const unrel = matches.filter((m) => UNRELEASED_RE.test(m[0]))
  if (unrel.length !== 1) {
    errors.push(`CHANGELOG.md 必须恰好包含一个 "## [Unreleased]" 标题（当前找到 ${unrel.length} 个）`)
    return errors
  }
  if (matches.length > 1 && matches[0].index !== unrel[0].index) {
    errors.push('"## [Unreleased]" 必须放在第一个版本小节之前')
  }

  for (let i = 0; i < matches.length; i++) {
    const h = matches[i][0].trim()
    if (h === '## [Unreleased]') continue
    const isSemver = /^## \[v\d+\.\d+\.\d+\] - \d{4}-\d{2}-\d{2}$/.test(h)
    const isDate = /^## \d{4}-\d{2}-\d{2}/.test(h)
    if (!isSemver && !isDate) {
      errors.push(`版本小节标题格式不规范: ${h}（应为 "## [vX.Y.Z] - YYYY-MM-DD" 或 "## YYYY-MM-DD..."）`)
    }
    const start = h.length + matches[i].index
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length
    const block = text.slice(start, end)
    const hasBullet = contentLines(block).some((l) => l.trim().startsWith('- '))
    if (!hasBullet) errors.push(`版本小节「${h}」下没有任何 "- " 变更条目`)
  }
  return errors
}

const CATEGORY_ALIASES = {
  安全: '安全',
  修复: '修复',
  功能: '功能',
  工程: '工程与维护',
  测试: '工程与维护',
  文档: '工程与维护',
  构建: '工程与维护',
  工程与维护: '工程与维护',
}

/** 往 [Unreleased] 下追加一条记录（可按分类归入 ### 小节，保持文件格式始终通过结构校验） */
export function appendUnreleasedEntry(md, rawEntry, category) {
  const cleanText = String(rawEntry || '').replace(/\s+/g, ' ').replace(/^-+\s*/, '').trim()
  if (!cleanText) throw new Error('更新内容不能为空')
  const cat = category ? CATEGORY_ALIASES[String(category).trim()] : undefined
  if (category && !cat) throw new Error(`未知更新分类「${category}」（可选：安全 / 修复 / 功能 / 工程）`)

  const text = String(md).replace(/\r\n/g, '\n')
  const m = UNRELEASED_RE.exec(text)
  if (!m) throw new Error('CHANGELOG.md 缺少 "## [Unreleased]" 小节')

  const bodyStart = m.index + m[0].length
  const nextHeadingRe = /^## /gm
  nextHeadingRe.lastIndex = bodyStart
  const nextHeading = nextHeadingRe.exec(text)
  const blockEnd = nextHeading ? nextHeading.index : text.length
  const block = text.slice(bodyStart, blockEnd)
  const lines = block.split('\n')
  const bullet = `- ${cleanText}`

  if (cat) {
    const hRe = new RegExp(`^###\\s+${cat}\\s*$`)
    const hIdx = lines.findIndex((l) => hRe.test(l.trim()))
    if (hIdx >= 0) {
      // 找到该小节最后一个内容行的位置插入
      let insertAt = hIdx + 1
      for (let i = hIdx + 1; i < lines.length; i++) {
        if (/^###\s+/.test(lines[i])) break
        if (lines[i].trim()) insertAt = i + 1
      }
      lines.splice(insertAt, 0, bullet)
    } else {
      // 新建分类小节插到分类区（第一个 ### 之前或块末尾有效行前）
      const firstSub = lines.findIndex((l) => /^###\s+/.test(l))
      if (firstSub >= 0) lines.splice(firstSub, 0, `### ${cat}`, '', bullet, '')
      else {
        let tailIdx = lines.length
        while (tailIdx > 0 && !lines[tailIdx - 1].trim()) tailIdx--
        lines.splice(tailIdx, 0, '', `### ${cat}`, '', bullet)
      }
    }
  } else {
    // 未指定分类：插到最后一个非空内容行之后（若只有注释则放到块尾）
    const stripped = block.replace(/<!--[\s\S]*?-->/g, '')
    const hasBullet = stripped.split('\n').some((l) => l.trim().startsWith('- '))
    if (hasBullet) {
      let lastContent = lines.length - 1
      while (lastContent >= 0 && (!lines[lastContent].trim() || lines[lastContent].trim().startsWith('<!--'))) lastContent--
      lines.splice(lastContent + 1, 0, bullet)
    } else {
      lines.push('', bullet)
    }
  }

  const next = text.slice(0, bodyStart) + lines.join('\n').replace(/\s+$/, '') + '\n\n' + text.slice(blockEnd).replace(/^\s+/, '')
  const errs = validateChangelogStructure(next)
  if (errs.length) throw new Error('追加后 CHANGELOG 结构校验失败: ' + errs.join('；'))
  return next
}

/** 把 [Unreleased] 下的内容归档成 `## [tag] - dateStr` 小节，并留出干净的空 [Unreleased] */
export function rolloverUnreleased(md, tag, dateStr) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`归档 tag 格式不合法: ${tag}`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) throw new Error(`归档日期格式不合法: ${dateStr}`)

  const text = String(md)
  const m = UNRELEASED_RE.exec(text)
  if (!m) throw new Error('CHANGELOG.md 缺少 "## [Unreleased]" 小节')

  const bodyStart = m.index + m[0].length
  const reNext = /^## /gm
  reNext.lastIndex = bodyStart
  const nextHeading = reNext.exec(text)
  const nextIdx = nextHeading ? nextHeading.index : text.length

  const body = text.slice(bodyStart, nextIdx)
  const cleanBody = body.replace(/<!--[\s\S]*?-->/g, '').replace(/\r\n/g, '\n').trim()

  if (!cleanBody || !cleanBody.split('\n').some((l) => l.trim().startsWith('- '))) {
    throw new Error('CHANGELOG.md 的 [Unreleased] 下还没有填写 "- " 更新条目，拒绝发版。请先补写本次更新日志。')
  }

  const prefix = text.slice(0, m.index).replace(/\s+$/, '') + '\n\n'
  const tail = text.slice(nextIdx)
  const freshUnreleased = '## [Unreleased]\n\n<!-- 每次改动在这里按类型记录 1–3 行；npm run release 会自动把这里归档为下一个版本小节 -->\n\n'
  const releasedSection = `## [${tag}] - ${dateStr}\n\n${cleanBody}\n\n`

  const next = prefix + freshUnreleased + releasedSection + tail.replace(/^\s+/, '')
  const errs = validateChangelogStructure(next)
  if (errs.length) throw new Error('归档后的 CHANGELOG 校验失败: ' + errs.join('；'))
  return next
}
