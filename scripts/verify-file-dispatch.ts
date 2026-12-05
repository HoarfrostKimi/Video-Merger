// 真实投稿页验证：DOM.setFileInputFiles + Runtime.callFunctionOn 事件派发链路。
// 只塞一个 4KB 的假 mp4，观察 B站 是否收到 change（不会点投稿）。
import { writeFileSync, unlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PORT = 9333
const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const fake = join(tmpdir(), 'cdp-dispatch-test.mp4')

async function main() {
  writeFileSync(fake, Buffer.alloc(4096, 0))
  const { conn, sessionId } = await openUploadPage(PORT, PAGE)
  const driver = new Driver(conn, sessionId, (m) => console.log('[driver]', m))
  try {
    const ready = await driver.waitForOrThrow(
      async () => {
        await driver.ensureAgent()
        const p = await driver.call<{ host?: string; isLoginPage?: boolean }>('probe')
        if (p.isLoginPage || !(p.host || '').includes('member.bilibili.com')) return null
        const inp = await driver.call<{ ok: boolean; primary?: boolean; selector?: string }>('findVideoInput', true)
        return inp.ok && inp.primary ? inp : null
      },
      { timeoutMs: 60000, intervalMs: 500, timeoutMessage: '主上传入口未就绪' }
    )
    console.log('就绪入口:', JSON.stringify(ready))

    await driver.setFileToInput([fake], 'video')
    console.log('>>> setFileToInput 成功（文件已写入 + 事件已在 objectId 上派发）')

    for (let i = 1; i <= 8; i++) {
      await driver.sleep(1000)
      const s = await driver.eval<{ title: number; text: string }>(`(() => ({
        title: document.querySelectorAll('input[placeholder*="标题"]').length,
        text: (document.body.innerText || '').slice(0, 200).replace(/\\s+/g, ' ')
      }))()`)
      console.log(`  +${i}s`, JSON.stringify(s))
      if (s.title > 0 || /格式|解析失败|上传失败/.test(s.text)) break
    }
  } finally {
    // 刷新页面，恢复干净现场
    await conn.send('Page.reload', {}, sessionId).catch(() => {})
    conn.close()
    try { unlinkSync(fake) } catch { /* ignore */ }
  }
}

main().catch((e) => { console.error('验证失败:', (e as Error).message); process.exit(1) })
