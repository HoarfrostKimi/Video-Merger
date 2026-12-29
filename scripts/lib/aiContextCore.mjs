// scripts/lib/aiContextCore.mjs - 给云端网页 AI 打包项目上下文的纯函数组装（白名单防泄密，绝不读 .env/密钥/本地运行配置）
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

const DEFAULT_EXCERPT_FILES = [
  'package.json',
  'src/main/index.ts',
  'src/main/controlServer.ts',
  'src/main/fileServer.ts',
  'src/main/biliUploader/uploader.ts',
  'src/main/biliUploader/driver.ts',
  'bilibili-extension/src/content/flow.js',
  'bilibili-extension/src/content/index.js',
]

function fence(rel, content) {
  const lang = rel.endsWith('.ts') || rel.endsWith('.tsx') ? 'ts' : rel.endsWith('.json') ? 'json' : rel.endsWith('.yml') ? 'yaml' : rel.endsWith('.md') ? 'md' : 'js'
  return `### \`${rel}\`\n\n\`\`\`${lang}\n${content}\n\`\`\`\n`
}

export function buildContextPack({ rootDir, extraFiles = [], gitInfo = '', excerptLines = 70 }) {
  const sections = [
    '# 视频合并工具 — AI 上下文包（由 npm run ai:context 生成）',
    '',
    '下面包含项目的维护规则、最新代码地图与核心文件内容。请严格按 AGENTS.md 的规则给出修改方案。',
    '',
    '## 1. 维护规则（AGENTS.md 全文）',
    readFileSync(resolve(rootDir, 'AGENTS.md'), 'utf-8'),
  ]

  if (existsSync(resolve(rootDir, 'CODEMAP.md'))) {
    sections.push('## 2. 代码地图（CODEMAP）', readFileSync(resolve(rootDir, 'CODEMAP.md'), 'utf-8'))
  }

  sections.push('## 3. 当前 Git 状态与近期提交', '```\n' + (gitInfo || '(未提供 git 信息)') + '\n```')

  sections.push('## 4. 核心入口文件节选（每个文件前 ' + excerptLines + ' 行，快速了解结构）')
  for (const rel of DEFAULT_EXCERPT_FILES) {
    const p = resolve(rootDir, rel)
    if (!existsSync(p)) continue
    const all = readFileSync(p, 'utf-8').split(/\r?\n/)
    sections.push(fence(rel + `（前 ${Math.min(excerptLines, all.length)}/${all.length} 行）`, all.slice(0, excerptLines).join('\n')))
  }

  if (extraFiles.length) {
    sections.push('## 5. 指定文件的完整内容')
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
