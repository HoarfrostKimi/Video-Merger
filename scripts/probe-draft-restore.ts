// 只读探针：打开投稿页后**不上传任何东西**，观察 90 秒。
// 目的：确认「3 张同名卡片」是页面自己恢复出来的历史任务，还是我们上传造成的。
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  console.log('浏览器端口', b.port, 'reused=', b.reused)
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, () => {})
  try {
    await d.waitFor(
      async () => {
        const ok = await d.eval<boolean>(`!!document.body && document.readyState !== 'loading'`)
        return ok ? { ok } : null
      },
      { timeoutMs: 45000, intervalMs: 500 }
    )
    await d.ensureAgent()

    for (let t = 0; t <= 90; t += 3) {
      const snap = await d.eval<any>(`(() => {
        var tasks = Array.prototype.slice.call(document.querySelectorAll('.task'))
        var txt = (document.body.innerText || '').replace(/\\s+/g, ' ')
        var hit = function (kw) { return txt.indexOf(kw) >= 0 }
        var dlg = document.querySelector('.bcc-dialog, .el-dialog, [class*="dialog"], [class*="modal"]')
        return {
          cards: tasks.length,
          names: tasks.map(function (t) { return (t.getAttribute && t.getAttribute('title') || '').replace(/\\.mp4$/i, '').slice(0, 40) }),
          sel: tasks.filter(function (t) { return /task-selected/.test(t.className || '') }).length,
          draft: hit('未提交的视频'),
          draftKw: ['草稿', '未提交', '继续编辑', '不用了'].filter(hit),
          dlgText: dlg ? (dlg.textContent || '').replace(/\\s+/g, ' ').slice(0, 120) : '',
          submitBtn: hit('立即投稿'),
          waitAuto: hit('等待视频上传完成后自动提交'),
          snippet: txt.slice(0, 160)
        }
      })()`).catch((e: Error) => ({ error: e.message }))
      console.log(`t=${t}s`, JSON.stringify(snap))
      if (t < 90) await d.sleep(3000)
    }
  } finally {
    conn.close()
  }
}
main().catch((e) => {
  console.error('失败:', (e as Error).message)
  process.exit(1)
})
