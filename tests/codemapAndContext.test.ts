import { describe, it, expect } from 'vitest'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
// @ts-expect-error 纯 JS 脚本测试
import { extractSummary, extractExports, renderCodeMap } from '../scripts/lib/codemapCore.mjs'
// @ts-expect-error 纯 JS 脚本测试
import { isAllowedExtraPath, buildContextPack } from '../scripts/lib/aiContextCore.mjs'

const root = resolve(__dirname, '..')

describe('自动代码地图 CODEMAP', () => {
  it('extractSummary 去掉文件名前缀提取首行职责；extractExports 提取函数/类/常量不含纯类型', () => {
    expect(extractSummary('// config.ts - 配置读写与缓存\nexport function loadConfig() {}')).toBe('配置读写与缓存')
    expect(extractSummary('// 只有中文说明\nconst a = 1')).toBe('只有中文说明')
    expect(extractSummary('import x from "y"\nfunction a(){}')).toBe('')
    const ex = extractExports('export async function foo() {} export class Bar {} export const X = 1 export interface Opt { a: number } export type T = string')
    expect(ex).toEqual(['foo', 'Bar', 'X'])
  })

  it('renderCodeMap 输出确定（无时间戳抖动）且包含关键文件与导出', () => {
    const a = renderCodeMap(root)
    const b = renderCodeMap(root)
    expect(a).toBe(b)
    expect(a).toContain('`src/main/biliUploader/uploader.ts`')
    expect(a).toContain('`parseTitle`')
    expect(a).toContain('bilibili-extension/src/content/flow.js')
    // 与磁盘上的 CODEMAP.md 一致（check:docs 一致性已在此单测锁定）
    expect(readFileSync(resolve(root, 'CODEMAP.md'), 'utf-8').replace(/\r\n/g, '\n')).toBe(a.replace(/\r\n/g, '\n'))
  })
})

describe('ai-context 白名单防泄密与打包', () => {
  it('isAllowedExtraPath 只允许源码与根目录白名单文件，拒绝密钥/.env/本地配置/仓库外路径', () => {
    expect(isAllowedExtraPath(root, 'src/shared/naming.ts')).toBe(true)
    expect(isAllowedExtraPath(root, 'bilibili-extension/src/content/flow.js')).toBe(true)
    expect(isAllowedExtraPath(root, 'package.json')).toBe(true)

    for (const bad of ['.env', '.env.local', 'bilibili-extension.pem', 'bilibili-extension.crx', 'user-data/config.json', '../outside.ts', 'node_modules/ws/index.js', 'config.json']) {
      expect(isAllowedExtraPath(root, bad), `不应放行: ${bad}`).toBe(false)
    }
  })

  it('buildContextPack 包含 AGENTS、CODEMAP 和指定白名单文件全文，拒绝的非白名单只给跳过提示不泄漏内容', () => {
    const { text, approxTokens } = buildContextPack({
      rootDir: root,
      extraFiles: ['src/shared/configRules.ts', '.env'],
      gitInfo: '## master\ncommit-x',
    })
    expect(text).toContain('## 1. 维护规则（AGENTS.md 全文）')
    expect(text).toContain('## 2. 代码地图（CODEMAP）')
    expect(text).toContain('CONFIG_LIMITS')
    expect(text).toContain('跳过未授权/非白名单文件')
    expect(approxTokens).toBeGreaterThan(1000)
  })
})
