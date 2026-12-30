import { describe, it, expect, afterEach } from 'vitest'
// @ts-expect-error 扩展为纯 JS ESM 模块，运行时直接导入
import { parseAndValidateAutoFiles, extractSafeFileName } from '../bilibili-extension/src/content/core/autoFilesGuard.js'
// @ts-expect-error 同上
import { hasActiveVisibilityClass } from '../bilibili-extension/src/content/steps/form.js'
// @ts-expect-error 同上
import { checkSubmitEvidence } from '../bilibili-extension/src/content/steps/submit.js'

function makeUrl(port: number, overrides: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    fileId: 'a'.repeat(32),
    token: 'b'.repeat(48),
    doneToken: 'c'.repeat(64),
    name: encodeURIComponent('测试视频_01.mp4'),
    ...overrides
  })
  return `http://127.0.0.1:${port}/?${params.toString()}`
}

describe('autoFilesGuard URL 来源与令牌校验', () => {
  it('接受同端口、同批次 doneToken 的本 App 127.0.0.1 下载 URL', () => {
    const u1 = makeUrl(34567, { fileId: '1'.repeat(32) })
    const u2 = makeUrl(34567, { fileId: '2'.repeat(32) })
    const r = parseAndValidateAutoFiles(u1 + ',' + u2)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.fileUrls.length).toBe(2)
      expect(r.origin).toBe('http://127.0.0.1:34567')
      expect(r.doneToken).toBe('c'.repeat(64))
    }
  })

  it('拒绝公网攻击者 URL、非 127.0.0.1 地址、非 http 协议与畸形端口', () => {
    const badUrls = [
      'https://attacker.example.com/payload.mp4?name=x.mp4',
      'http://192.168.1.100:8080/?fileId=' + 'a'.repeat(32) + '&token=' + 'b'.repeat(48) + '&doneToken=' + 'c'.repeat(64),
      'http://localhost:1234/?fileId=' + 'a'.repeat(32) + '&token=' + 'b'.repeat(48) + '&doneToken=' + 'c'.repeat(64),
      'file:///D:/a.mp4',
      'http://127.0.0.1/?fileId=' + 'a'.repeat(32) + '&token=' + 'b'.repeat(48) + '&doneToken=' + 'c'.repeat(64)
    ]
    for (const u of badUrls) {
      expect(parseAndValidateAutoFiles(u).ok).toBe(false)
    }
  })

  it('拒绝缺 token、短 token、跨端口混拼与不同批次 doneToken 混拼', () => {
    const valid = makeUrl(12345)
    expect(parseAndValidateAutoFiles(makeUrl(12345, { token: 'short' })).ok).toBe(false)
    expect(parseAndValidateAutoFiles(valid + ',' + makeUrl(12346, { doneToken: 'c'.repeat(64) })).ok).toBe(false)
    expect(
      parseAndValidateAutoFiles(valid + ',' + makeUrl(12345, { doneToken: 'd'.repeat(64) })).ok
    ).toBe(false)
  })

  it('extractSafeFileName 去除路径分隔符与危险字符并限制长度', () => {
    const u = 'http://127.0.0.1:1234/?name=' + encodeURIComponent('../../evil name.mp4')
    const name = extractSafeFileName(u, 0)
    expect(name).not.toContain('/')
    expect(name).not.toContain('\\')
    expect(name.endsWith('.mp4')).toBe(true)
  })
})

describe('扩展可见范围类名精确判定（防 inactive/unchecked 子串误判）', () => {
  it('认 active/checked/box-checked 精确 token，不误判 inactive 或 unchecked', () => {
    expect(hasActiveVisibilityClass('check-radio-v2-box check-radio-v2-box-checked')).toBe(true)
    expect(hasActiveVisibilityClass('check-radio-v2-container active')).toBe(true)
    expect(hasActiveVisibilityClass('checked')).toBe(true)
    expect(hasActiveVisibilityClass('check-radio-v2-box')).toBe(false)
    expect(hasActiveVisibilityClass('inactive')).toBe(false)
    expect(hasActiveVisibilityClass('check-radio-v2-box-unchecked')).toBe(false)
    expect(hasActiveVisibilityClass('')).toBe(false)
    expect(hasActiveVisibilityClass(undefined)).toBe(false)
  })
})

describe('扩展提交正信号判定（disabled/进度文案不算成功）', () => {
  const prevDoc = (globalThis as any).document
  const prevLoc = (globalThis as any).location

  afterEach(() => {
    ;(globalThis as any).document = prevDoc
    ;(globalThis as any).location = prevLoc
  })

  function setPage(href: string, text: string): void {
    ;(globalThis as any).document = { body: { innerText: text } }
    ;(globalThis as any).location = { href }
  }

  it('无正信号（如校验报错按钮禁用、上传进度文案）返回 null', () => {
    setPage('https://member.bilibili.com/platform/upload/video/frame', '标题不能为空')
    expect(checkSubmitEvidence()).toBeNull()
    setPage('https://member.bilibili.com/platform/upload/video/frame', '上传中 50%')
    expect(checkSubmitEvidence()).toBeNull()
  })

  it('识别等待自动提交、投稿中与跳转离开投稿页', () => {
    setPage('https://member.bilibili.com/platform/upload/video/frame', '等待视频上传完成后自动提交，请关闭当前页面取消自动投稿')
    expect(checkSubmitEvidence()?.how).toBe('waitAuto')
    setPage('https://member.bilibili.com/platform/upload/video/frame', '等待视频上传完后会自动提交，请勿关闭当前页面 取消自动提交 ..')
    expect(checkSubmitEvidence()?.how).toBe('waitAuto')
    setPage('https://member.bilibili.com/platform/upload/video/frame', '正在提交')
    expect(checkSubmitEvidence()?.how).toBe('submittingText')
    setPage('https://member.bilibili.com/platform/upload/video/list', '')
    expect(checkSubmitEvidence()?.how).toBe('urlChanged')
  })
})
