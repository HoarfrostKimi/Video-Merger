// scripts/lib/aiContextCore.mjs - 给任意 AI 打包「自包含交接包」的纯函数组装（白名单防泄密）
import { readFileSync, existsSync, statSync } from 'node:fs'
import { resolve, relative, isAbsolute } from 'node:path'

const ROOT_ALLOW = new Set([
  'package.json', 'tsconfig.json', 'tsconfig.node.json', 'tsconfig.web.json',
  'electron.vite.config.ts', 'electron-builder.yml', 'README.md', 'AGENTS.md', 'CHANGELOG.md',
])

/** 校验用户额外指定的文件是否在安全白名单内（防止把 .env / *.pem / user-data/config.json 发给外部 AI） */
export function isAllowedExtraPath(rootDir, filePath) {
  const abs = resolve(rootDir, filePath)
  if (!isAbsolute(abs)) return false
  const rel = relative(rootDir, abs).replace(/\\/g, '/')
  if (rel.startsWith('..') || isAbsolute(rel)) return false
  if (rel.includes('node_modules/')) return false
  if (/\.(env|pem|crx|key|p12|pfx)$/i.test(rel) || rel.startsWith('.env')) return false
  if (rel.startsWith('src/') || rel.startsWith('tests/') || rel.startsWith('bilibili-extension/src/')) {
    return existsSync(abs) && statSync(abs).isFile()
  }
  return ROOT_ALLOW.has(rel) && existsSync(abs) && statSync(abs).isFile()
}

// 默认 full 交接模式内嵌全文的核心文件（合并、配置、命名、决策、扩展流程核心，约 10 万字符量级，主流模型一次读完即可改核心逻辑）
export const CORE_FULL_FILES = [
  'src/shared/naming.ts',
  'src/shared/configRules.ts',
  'src/shared/configMigrations.ts',
  'src/shared/postMergePlan.ts',
  'src/main/scanUtils.ts',
  'src/main/autoMerge.ts',
  'src/main/ffmpeg.ts',
  'bilibili-extension/src/content/config.js',
  'bilibili-extension/src/content/flow.js',
  'bilibili-extension/src/content/core/title.js',
  'bilibili-extension/src/content/core/autoFilesGuard.js',
  'bilibili-extension/src/content/steps/submit.js',
]

const DEFAULT_EXCERPT_FILES = [
  'package.json',
  'src/main/index.ts',
  'src/main/controlServer.ts',
  'src/main/fileServer.ts',
  'src/main/biliUploader/uploader.ts',
  'src/main/biliUploader/driver.ts',
]

function fence(rel, content) {
  const lang = rel.startsWith('package.json') ? 'json' : (rel.endsWith('.ts') || rel.endsWith('.tsx')) ? 'ts' : rel.endsWith('.js') ? 'js' : 'txt'
  return `### \`${rel}\`\n\n\`\`\`${lang}\n${content}\n\`\`\`\n`
}

export function parseAiContextArgs(argv) {
  const extraFiles = []
  let mode = 'full'
  let out = ''
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--lite') mode = 'lite'
    else if (a === '--full') mode = 'full'
    else if (a === '--out') { out = argv[++i] || ''; }
    else if (a.startsWith('--out=')) { out = a.slice('--out='.length); }
    else if (!a.startsWith('--')) extraFiles.push(a)
  }
  return { mode, out, extraFiles }
}

export function buildContextPack({ rootDir, extraFiles = [], gitInfo = '', mode = 'full', excerptLines = 80 }) {
  const sections = [
    '# 视频合并工具 — 自包含 AI 交接包（由 npm run ai:context 生成）',
    '',
    `本文件是一个独立、完整的项目交接上下文（模式：${mode === 'full' ? '核心全文交接' : '速览节选'}）。你不需要访问本地文件系统也能理解架构与修改核心逻辑。`,
    '请严格按下面 AGENTS.md 与 AI-ONBOARDING.md 的规则给出修改方案（含对应 CHANGELOG 记录与测试验证说明）。',
    '',
    '## 1. 维护规则与安全红线（AGENTS.md 全文）',
    readFileSync(resolve(rootDir, 'AGENTS.md'), 'utf-8'),
    '## 2. 核心数据流与「想改什么去哪改」速查（docs/AI-ONBOARDING.md 全文）',
    readFileSync(resolve(rootDir, 'docs', 'AI-ONBOARDING.md'), 'utf-8'),
  ]

  if (existsSync(resolve(rootDir, 'CODEMAP.md'))) {
    sections.push('## 3. 全部源码职责与导出索引（CODEMAP）', readFileSync(resolve(rootDir, 'CODEMAP.md'), 'utf-8'))
  }

  sections.push('## 4. 当前 Git 状态与近期提交', '```\n' + (gitInfo || '(未提供 git 信息)') + '\n```')

  if (mode === 'lite') {
    sections.push('## 5. 核心入口文件节选（每个文件前 ' + excerptLines + ' 行；修改具体函数请用 full 模式或指定文件）')
    for (const rel of DEFAULT_EXCERPT_FILES) {
      const p = resolve(rootDir, rel)
      if (!existsSync(p)) continue
      const all = readFileSync(p, 'utf-8').split(/\r?\n/)
      sections.push(fence(rel + `（前 ${Math.min(excerptLines, all.length)}/${all.length} 行）`, all.slice(0, excerptLines).join('\n')))
    }
  } else {
    sections.push('## 5. 核心模块全文（可直接据此给出精确替换代码）')
    for (const rel of CORE_FULL_FILES) {
      const p = resolve(rootDir, rel)
      if (existsSync(p)) sections.push(fence(rel, readFileSync(p, 'utf-8')))
    }
  }

  if (extraFiles.length) {
    sections.push('## 6. 额外指定文件全文')
    for (const rel of extraFiles) {
      if (!isAllowedExtraPath(rootDir, rel)) {
        sections.push(`> 跳过未授权/非白名单文件: \`${rel}\`（本工具禁止打包密钥、.env、本地配置或仓库外文件）\n`)
        continue
      }
      const norm = relative(rootDir, resolve(rootDir, rel)).replace(/\\/g, '/')
      sections.push(fence(norm, readFileSync(resolve(rootDir, norm), 'utf-8')))
    }
  }

  const text = sections.join('\n\n') + '\n'
  return { text, chars: text.length, approxTokens: Math.ceil(text.length * 0.65) }
}
