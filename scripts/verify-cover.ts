// 真实页面验证：ffmpeg 截帧 → 打开封面编辑器 → 注入图片 → 等预览 → 确认
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'
import { captureCoverFrames, cleanupFrames } from '../src/main/biliUploader/frame'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const VIDEO = 'C:/Users/zxy13/AppData/Local/Temp/bili-probe-114052.mp4'

async function main() {
  const b = await launchBrowser({
    debugPort: 9333,
    userDataDir: 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile',
    startUrl: PAGE,
  })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('[d]', m))
  let frames: any = null
  try {
    await d.waitForOrThrow(async () => {
      await d.ensureAgent()
      const p = await d.call<any>('probe')
      if (p.isLoginPage || !(p.host || '').includes('member.bilibili.com')) return null
      const inp = await d.call<any>('findVideoInput', true)
      return inp.ok && inp.primary ? inp : null
    }, { timeoutMs: 60000, intervalMs: 500, timeoutMessage: '入口未就绪' })

    const dlg = await d.call<any>('findDraftResumeDialog')
    if (dlg.ok) { await d.clickAt(dlg.c); await d.sleep(800); console.log('已关闭草稿框') }

    console.log('上传视频...')
    await d.setFileToInput([VIDEO], 'video')
    await d.waitForOrThrow(async () => {
      const r = await d.call<any>('findTitleInput')
      return r.ok ? r : null
    }, { timeoutMs: 60000, intervalMs: 500, timeoutMessage: '表单未出现' })
    console.log('表单已就绪')

    console.log('ffmpeg 截帧...')
    frames = await captureCoverFrames(VIDEO)
    console.log('截帧:', JSON.stringify({ at: frames.atSeconds, a: frames.ratio43, b: frames.ratio169 }))

    const entry = await d.call<any>('findCoverEntry')
    console.log('封面入口:', JSON.stringify(entry))
    if (!entry.ok) throw new Error('未找到封面入口')
    await d.clickAt(entry.c, { delayMs: 60 })

    const opened = await d.waitFor(async () => {
      const r = await d.call<any>('coverDialogState')
      return r.open ? r : null
    }, { timeoutMs: 20000, intervalMs: 300 })
    if (!opened) throw new Error('封面弹窗未打开')
    console.log('封面弹窗已打开')

    const inputs = await d.waitForOrThrow(async () => {
      const r = await d.call<any>('findCoverInputs')
      return r.ok ? r : null
    }, { timeoutMs: 10000, intervalMs: 300, timeoutMessage: '未找到封面 input' })
    console.log('封面 input 数:', inputs.count)

    const files = inputs.count >= 2 ? [frames.ratio43, frames.ratio169] : [frames.ratio43]
    for (let i = 0; i < Math.min(inputs.count, files.length); i++) {
      await d.setFileToInput([files[i]], 'cover', i)
      console.log(`注入封面 ${i + 1}`)
      await d.sleep(500)
    }

    const up = await d.waitFor(async () => {
      const r = await d.call<any>('coverUploaded')
      return r.done ? r : null
    }, { timeoutMs: 20000, intervalMs: 400 })
    console.log('封面上传结果:', JSON.stringify(up))
    if (!up) {
      const cur = await d.call<any>('coverUploaded')
      throw new Error(`封面上传未完成（${cur.reason}）`)
    }

    const btn = await d.waitFor(async () => {
      const r = await d.call<any>('findCoverConfirm')
      return r.ok && r.enabled ? r : null
    }, { timeoutMs: 20000, intervalMs: 300 })
    console.log('完成按钮:', JSON.stringify(btn))
    if (!btn) {
      const diag = await d.call<any>('findCoverConfirm')
      throw new Error(`未找到可用「完成」按钮: ${JSON.stringify(diag.buttons || [])}`)
    }
    await d.clickAt(btn.c, { delayMs: 60 })
    const closed = await d.waitFor(async () => {
      const s = await d.call<any>('coverDialogState')
      return s.closed ? s : null
    }, { timeoutMs: 8000, intervalMs: 250 })
    console.log(closed ? '>>> 封面设置成功，弹窗已关闭' : '>>> 弹窗未关闭')
  } finally {
    cleanupFrames(frames?.ratio43, frames?.ratio169)
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
