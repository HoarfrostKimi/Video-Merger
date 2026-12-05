// 真机验证：走生产代码路径 driver.setFileToInput(video)，确认只入队 1 张卡片。
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const FILE = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-probe-1205.mp4'

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('[d]', m))
  try {
    await d.waitFor(
      async () => {
        const ok = await d.eval<boolean>(`!!document.body && document.readyState !== 'loading'`)
        return ok ? { ok } : null
      },
      { timeoutMs: 45000, intervalMs: 500 }
    )
    await d.waitFor(
      async () => {
        await d.ensureAgent()
        const r = await d.call<{ ok: boolean; primary?: boolean }>('findVideoInput', true)
        return r.ok && r.primary ? r : null
      },
      { timeoutMs: 45000, intervalMs: 500 }
    )
    console.log('卡片数(上传前):', await d.eval<number>(`document.querySelectorAll('.task').length`))

    await d.setFileToInput([FILE], 'video')

    for (let i = 1; i <= 15; i++) {
      await d.sleep(1000)
      const info = await d.call<{ count: number; texts: string[] }>('countTaskCards')
      const form = await d.call<{ ok: boolean }>('findTitleInput')
      console.log(`t=${i}s 卡片=${info.count} 表单=${form.ok} ${JSON.stringify(info.texts)}`)
      if (form.ok && i >= 4) break
    }
    const final = await d.call<{ count: number; texts: string[] }>('countTaskCards')
    console.log(final.count === 1 ? '✅ 通过：1 个视频 = 1 张卡片' : `❌ 失败：卡片数 ${final.count}`)
    if (final.count !== 1) process.exitCode = 1
  } finally {
    conn.close()
  }
}
main().catch((e) => {
  console.error('失败:', (e as Error).message)
  process.exit(1)
})
