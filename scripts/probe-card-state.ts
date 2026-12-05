// 探针：真实大文件（140MB）当 P1 + 小文件当 P2，观察每张卡片的真实上传文案与进度，
// 验证 allCardsUploaded 的 settled 判据（不再靠「上传完成」四个字）。全程不投稿。
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const BIG = 'D:\\抖音\\合并完成视频\\聊会_2026-12-04_215803.mp4'
const SMALL = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v2.mp4'
const MAX_WAIT_MS = 8 * 60 * 1000

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('  [d]', m))

  try {
    await d.waitFor(async () => { await d.ensureAgent(); const p = await d.call<any>('probe'); return p && p.host ? p : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.waitFor(async () => { const r = await d.call<any>('findVideoInput', true); return r.ok && r.primary ? r : null }, { timeoutMs: 45000, intervalMs: 500 })

    console.log('--- 传 P1（140MB 真实文件）---')
    await d.setFileToInput([BIG], 'video')
    await d.waitFor(async () => { const r = await d.call<any>('findTitleInput'); return r.ok ? r : null }, { timeoutMs: 120000, intervalMs: 500 })
    console.log('表单已就绪，P1 此时还在上传')

    const t0 = Date.now()
    const show = async (tag: string) => {
      const cp = await d.call<any>('allCardsUploaded')
      const line = (cp.detail || [])
        .map((x: any) => `${(x.text || '').split(' ')[0].slice(0, 18)}[${x.state}${x.pct ? ' ' + x.pct : ''}]`)
        .join(' | ')
      console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s ${tag}: total=${cp.total} done=${cp.done} uploading=${cp.uploading} waiting=${cp.waiting} settled=${cp.settled} → ${line}`)
      return cp
    }
    await show('P1 上传中')

    console.log('--- 立刻用「添加视频」加 P2（小文件）---')
    await d.setFileViaAddVideo([SMALL])

    for (;;) {
      await d.sleep(3000)
      const cp = await show('轮询')
      if (cp.failed > 0) { console.log('❌ 有卡片上传失败'); break }
      if (cp.settled) { console.log('✅ 全部 settled（判定可以投稿）'); break }
      if (Date.now() - t0 > MAX_WAIT_MS) { console.log('⏱ 8 分钟仍未 settled（大文件还没传完）'); break }
    }
  } finally {
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
