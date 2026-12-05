// 探查投稿页分P 卡片：数量、选中态、删除按钮（×）
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('[d]', m))
  try {
    await d.waitFor(async () => {
      await d.ensureAgent()
      const p = await d.call<any>('probe')
      return p && p.host ? p : null
    }, { timeoutMs: 60000, intervalMs: 500 })
    await d.sleep(3000)

    const info = await d.eval<any>(`(() => {
      var tasks = Array.prototype.slice.call(document.querySelectorAll('.task'))
      var rectOf = function (el) { var r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top) } }
      var dump = function (t) {
        var all = Array.prototype.slice.call(t.querySelectorAll('*'))
        return {
          cls: t.className,
          text: (t.textContent || '').replace(/\\s+/g, ' ').slice(0, 60),
          html: t.outerHTML.replace(/\\s+/g, ' ').slice(0, 900),
          kids: all.map(function (e) {
            var r = e.getBoundingClientRect()
            return { tag: e.tagName, cls: (e.className || '').toString().slice(0, 60), text: (e.textContent || '').replace(/\\s+/g, '').slice(0, 8), w: Math.round(r.width), h: Math.round(r.height) }
          }).filter(function (k) { return k.w > 0 || /close|delete|del|remove|icon/i.test(k.cls) })
        }
      }
      var selected = document.querySelector('.task.task-selected') || document.querySelector('.task-selected')
      return {
        count: tasks.length,
        texts: tasks.map(function (t) { return (t.textContent || '').replace(/\\s+/g, ' ').slice(0, 40) }),
        firstTask: tasks[0] ? dump(tasks[0]) : null,
        selectedTask: selected ? dump(selected) : null,
        dialogPresent: document.body.innerText.indexOf('未提交的视频') >= 0,
        pageText: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 200)
      }
    })()`)
    console.log(JSON.stringify(info, null, 2))
  } finally {
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
