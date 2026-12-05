// 探查投稿页分P 卡片：数量、选中态、删除按钮（×）
// 只读，不上传不投稿；打开页面让 B站 恢复本地草稿即可复现多卡片现场。
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'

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
    // 导航刚发出时 document.body 还是 null，先等页面真正落地
    await d.waitFor(
      async () => {
        const ok = await d.eval<boolean>(`!!document.body && document.readyState !== 'loading'`)
        return ok ? { ok } : null
      },
      { timeoutMs: 45000, intervalMs: 500 }
    )
    // 给草稿恢复留时间（弹框/卡片都是陆续渲染的）
    for (let i = 1; i <= 6; i++) {
      const n = await d.eval<number>(`document.querySelectorAll('.task').length`)
      console.log(`t=${i * 1000}ms 卡片数=${n}`)
      if (i === 1) {
        const dlg = await d.call<any>('findDraftResumeDialog')
        console.log('草稿弹框:', JSON.stringify(dlg))
      }
      await d.sleep(1000)
    }

    const info = await d.eval<any>(`(() => {
      var tasks = Array.prototype.slice.call(document.querySelectorAll('.task'))
      var rectOf = function (el) { var r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top) } }
      var dump = function (t) {
        var all = Array.prototype.slice.call(t.querySelectorAll('*'))
        return {
          cls: (t.className || '').toString(),
          text: (t.textContent || '').replace(/\\s+/g, ' ').slice(0, 60),
          rect: rectOf(t),
          html: t.outerHTML.replace(/\\s+/g, ' ').slice(0, 1500),
          kids: all.map(function (e) {
            var r = e.getBoundingClientRect()
            return {
              tag: e.tagName,
              cls: (e.className || '').toString().slice(0, 70),
              text: (e.textContent || '').replace(/\\s+/g, '').slice(0, 10),
              title: (e.getAttribute && e.getAttribute('title') || '').slice(0, 20),
              w: Math.round(r.width), h: Math.round(r.height)
            }
          }).filter(function (k) { return k.w > 0 || /close|delete|del|remove|trash|icon/i.test(k.cls) })
        }
      }
      var selected = document.querySelector('.task.task-selected') || document.querySelector('.task-selected')
      return {
        count: tasks.length,
        texts: tasks.map(function (t) { return (t.textContent || '').replace(/\\s+/g, ' ').slice(0, 40) }),
        firstTask: tasks[0] ? dump(tasks[0]) : null,
        lastTask: tasks.length ? dump(tasks[tasks.length - 1]) : null,
        selectedTask: selected ? dump(selected) : null,
        dialogPresent: document.body.innerText.indexOf('未提交的视频') >= 0,
        pageText: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 300)
      }
    })()`)
    console.log(JSON.stringify(info, null, 2))
  } finally {
    conn.close()
  }
}
main().catch((e) => {
  console.error('失败:', (e as Error).message)
  process.exit(1)
})
