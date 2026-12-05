// 受控实验：只上传 1 个小视频，然后**什么都不做**，观察 150 秒卡片数。
// 用来判定「1 个视频变 3 张卡片」是上传造成的，还是后续填表步骤造成的。
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const FILE = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v1.mp4'

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('[d]', m))
  try {
    await d.waitFor(
      async () => {
        await d.ensureAgent()
        const p = await d.call<any>('probe')
        return p && p.host ? p : null
      },
      { timeoutMs: 60000, intervalMs: 500 }
    )
    await d.waitFor(
      async () => {
        const r = await d.call<any>('findVideoInput', true)
        return r.ok && r.primary ? r : null
      },
      { timeoutMs: 45000, intervalMs: 500 }
    )
    const before = await d.call<any>('countTaskCards')
    console.log('上传前卡片数:', before.count)

    await d.setFileToInput([FILE], 'video')
    console.log('文件已交给浏览器，开始观察...')

    for (let t = 0; t <= 150; t += 5) {
      const s = await d.eval<any>(`(() => {
        var tasks = Array.prototype.slice.call(document.querySelectorAll('.task'))
        var txt = (document.body.innerText || '').replace(/\\s+/g, ' ')
        return {
          cards: tasks.length,
          names: tasks.map(function (x) { return (x.getAttribute('title') || '').replace(/\\.mp4$/i, '').slice(0, 32) }),
          form: !!document.querySelector('input.input-val, input[placeholder*="标题"]'),
          uploadTxt: (txt.match(/\\d+(\\.\\d+)?MB\\/[\\d.]+MB/) || [''])[0],
          draft: txt.indexOf('未提交的视频') >= 0
        }
      })()`).catch((e: Error) => ({ error: e.message }))
      console.log(`t=${t}s`, JSON.stringify(s))
      if (t < 150) await d.sleep(5000)
    }
  } finally {
    conn.close()
  }
}
main().catch((e) => {
  console.error('失败:', (e as Error).message)
  process.exit(1)
})
