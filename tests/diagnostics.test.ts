import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { sanitizeConfigForDiagnostics, buildDiagnosticsZip } from '../src/main/diagnostics'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vm-diag-test-'))
})

afterEach(() => {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
})

describe('诊断包配置脱敏', () => {
  it('密码/token/cookie/passkey 等敏感字段全部替换 ***，普通配置保留', () => {
    const clean = sanitizeConfigForDiagnostics({
      controlPassword: 'plain-pass-520606',
      apiToken: 'tok-secret-abcdef',
      cookieHeader: 'SESSDATA=xyz',
      passkey: 'pk-123',
      concurrency: 3,
      nested: { authSecret: 's3cr3t', note: 'keep me' },
      emptyPassword: '',
    })
    expect(clean.controlPassword).toBe('***')
    expect(clean.apiToken).toBe('***')
    expect(clean.cookieHeader).toBe('***')
    expect(clean.passkey).toBe('***')
    expect(clean.concurrency).toBe(3)
    expect((clean.nested as any).authSecret).toBe('***')
    expect((clean.nested as any).note).toBe('keep me')
    expect(clean.emptyPassword).toBe('')
  })
})

describe('诊断包 zip 构建与内容完整性', () => {
  it('生成有效 zip：含版本摘要/脱敏配置/日志尾部/最近 5 张截图，且全文不出现原始密码或 token', () => {
    mkdirSync(join(dir, 'bili-cdp-logs'), { recursive: true })
    mkdirSync(join(dir, 'diagnostics', 'daily'), { recursive: true })
    writeFileSync(join(dir, 'diagnostics', 'daily', '2026-12-29.md'), '# 每日故障报告\n- 示例：窗口无响应')
    // 构造超长日志，前面塞一个旧的秘密 token 字符串（如果在被截掉的前部则验证截断；另外把秘密放配置里）
    writeFileSync(join(dir, 'bili-cdp.log'), 'OLD-HEADER-LINE\n' + 'x'.repeat(200000) + '\nLATEST-ERROR-LINE: 封面失败\n')
    for (let i = 1; i <= 7; i++) {
      const f = join(dir, 'bili-cdp-logs', `shot-${i}.jpg`)
      writeFileSync(f, Buffer.from(`jpg-content-${i}`))
      const t = new Date(1700000000000 + i * 60000)
      utimesSync(f, t, t)
    }

    const zip = buildDiagnosticsZip({
      userDataDir: dir,
      config: { controlPassword: 'super-secret-raw-pw', apiToken: 'raw-token-value', concurrency: 2 },
      buildInfo: { version: '1.0.0', commit: 'abc12345', branch: 'master' },
      status: { isMerging: false },
      now: new Date('2026-12-29T16:00:00.000Z'),
    })

    expect(zip.includedScreenshots).toBe(5)
    const files = unzipSync(zip.data)
    const names = Object.keys(files)
    expect(names).toContain('summary.json')
    expect(names).toContain('config.sanitized.json')
    expect(names).toContain('logs/bili-cdp.log')
    expect(names).toContain('maintenance/2026-12-29.md')
    expect(Buffer.from(files['maintenance/2026-12-29.md']).toString('utf-8')).toContain('窗口无响应')
    expect(names.filter((n) => n.startsWith('screenshots/')).length).toBe(5)
    // 最新 5 张应为 shot-3 ~ shot-7
    expect(names).toContain('screenshots/shot-7.jpg')
    expect(names).toContain('screenshots/shot-3.jpg')
    expect(names).not.toContain('screenshots/shot-1.jpg')

    const summary = JSON.parse(Buffer.from(files['summary.json']).toString('utf-8'))
    expect(summary.buildInfo.commit).toBe('abc12345')
    const logTail = Buffer.from(files['logs/bili-cdp.log']).toString('utf-8')
    expect(logTail).toContain('LATEST-ERROR-LINE: 封面失败')
    expect(logTail.length).toBeLessThan(170000)

    // 跨条目全文检索敏感值不得泄漏
    for (const content of Object.values(files)) {
      const text = Buffer.from(content).toString('utf-8')
      expect(text).not.toContain('super-secret-raw-pw')
      expect(text).not.toContain('raw-token-value')
    }
  })
})
