// scripts/lib/checkCore.mjs - check:all 输出摘要纯函数（从长日志中抽取关键错误行供 AI 快速定位）

/** 从构建/测试日志中挑出关键错误行（最多 maxLines 行），没有命中时退回末尾几行 */
export function extractErrorTail(logText, maxLines = 30) {
  const lines = String(logText || '').replace(/\r/g, '').split('\n')
  const interesting = []
  const re = /(FAIL|Failed Tests|Test Files|Tests\s+\d+ failed|error TS\d+|TS\d+:|Error:|AssertionError|\[check-[a-z]+\]|^\s*[-+] Expected|^\s*[-+] Received|→.*failed)/i
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) {
      // 顺带带上该错误行后面紧跟的 1-2 行上下文（截断栈时有用）
      interesting.push(lines[i])
      if (/error TS\d+|AssertionError|Error:/.test(lines[i])) {
        for (let k = 1; k <= 2 && i + k < lines.length; k++) {
          const nx = lines[i + k]
          if (nx.trim() && !re.test(nx)) { interesting.push(nx); i++ }
        }
      }
    }
  }
  const chosen = interesting.length ? interesting : lines.filter((l) => l.trim()).slice(-maxLines)
  return chosen.slice(-maxLines).join('\n')
}

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

/** 提取 Markdown 行内代码里的仓库文件/目录路径，返回磁盘上不存在或失效的路径列表（跳过代码块与含 * 的通配符） */
export function findInvalidDocPaths(markdown, rootDir) {
  const text = String(markdown || '').replace(/```[\s\S]*?```/g, '')
  const spans = text.match(/`[^`\n]+`/g) || []
  const bad = []
  for (const raw of spans) {
    const t = raw.slice(1, -1).trim()
    if (t.includes('*') || t.includes('..')) continue
    const isPath = /^(?:src|tests|bilibili-extension)\/[\w./-]+$/.test(t) &&
      (/\.(ts|tsx|js|mjs|json|css|yml|yaml|html)$/.test(t) || t.endsWith('/'))
    if (!isPath) continue
    if (!existsSync(resolve(rootDir, t))) bad.push(t)
  }
  return [...new Set(bad)]
}

export function formatCheckSummary(steps) {
  const ok = steps.every((s) => s.ok)
  const lines = steps.map((s) => `${s.ok ? 'PASS' : 'FAIL'}  ${s.name}  (${(s.durationMs / 1000).toFixed(1)}s, exit=${s.exitCode})`)
  return { ok, summary: lines.join('\n') }
}
