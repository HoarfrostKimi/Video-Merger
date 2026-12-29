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

const ALLOWED_STEP_KEYS = new Set(['id', 'name', 'if', 'uses', 'with', 'run', 'env', 'continue-on-error', 'timeout-minutes', 'shell', 'working-directory'])
const ALLOWED_JOB_KEYS = new Set(['name', 'runs-on', 'timeout-minutes', 'env', 'steps', 'needs', 'if', 'strategy', 'continue-on-error', 'concurrency', 'permissions', 'outputs', 'container', 'services'])

/** GitHub Actions workflow 文档结构合法性检查（防手改 YAML 出 'with:/n' 这类非法键导致云端启动前失败） */
export function validateWorkflowDoc(doc) {
  const errors = []
  if (!doc || typeof doc !== 'object') return ['workflow 根节点不是对象']
  if (!doc.name || typeof doc.name !== 'string') errors.push('workflow 缺少字符串 name')
  if (!doc.jobs || typeof doc.jobs !== 'object' || !Object.keys(doc.jobs).length) {
    errors.push('workflow 缺少非空 jobs')
    return errors
  }
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    if (!job || typeof job !== 'object') { errors.push(`job ${jobId} 不是对象`); continue }
    for (const k of Object.keys(job)) if (!ALLOWED_JOB_KEYS.has(k)) errors.push(`job ${jobId} 含非法键 "${k}"`)
    if (!job['runs-on'] && !job.uses) errors.push(`job ${jobId} 缺少 runs-on`)
    if (!Array.isArray(job.steps)) continue // 复用型 workflow 允许 uses 而无 steps
    for (let i = 0; i < job.steps.length; i++) {
      const st = job.steps[i]
      if (!st || typeof st !== 'object') { errors.push(`job ${jobId} step #${i + 1} 不是对象`); continue }
      for (const k of Object.keys(st)) {
        if (!ALLOWED_STEP_KEYS.has(k)) errors.push(`job ${jobId} step #${i + 1} 含非法键 "${k}"（注意冒号后空格与换行）`)
      }
      if (!st.uses && !st.run) errors.push(`job ${jobId} step #${i + 1} 既没有 uses 也没有 run`)
      if (st.with !== undefined && (!st.with || typeof st.with !== 'object' || Array.isArray(st.with))) {
        errors.push(`job ${jobId} step #${i + 1} 的 with 必须是键值映射对象`)
      }
    }
  }
  return errors
}

export function formatCheckSummary(steps) {
  const ok = steps.every((s) => s.ok)
  const lines = steps.map((s) => `${s.ok ? 'PASS' : 'FAIL'}  ${s.name}  (${(s.durationMs / 1000).toFixed(1)}s, exit=${s.exitCode})`)
  return { ok, summary: lines.join('\n') }
}
