// 受控实验：真投一稿（仅自己可见），观察投稿后页面到底变成什么样。
// 目的：确定「同一页面投下一个视频」之前应该等什么信号。
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const FILE = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v2.mp4'

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('   [d]', m))
  try {
    await d.waitFor(async () => { await d.ensureAgent(); const p = await d.call<any>('probe'); return p && p.host ? p : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.waitFor(async () => { const r = await d.call<any>('findVideoInput', true); return r.ok && r.primary ? r : null }, { timeoutMs: 45000, intervalMs: 500 })

    await d.setFileToInput([FILE], 'video')
    await d.waitFor(async () => { const r = await d.call<any>('findTitleInput'); return r.ok ? r : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.sleep(1500)
    await d.call('setTitle', 'probe-submit-after')

    const { openers } = await d.call<any>('declarationOpeners')
    if (openers.length) { await d.clickAt(openers[0].c, { delayMs: 50 }); await d.sleep(1200); console.log('decl:', JSON.stringify(await d.call<any>('clickDeclarationOption'))) }
    await d.sleep(800)
    const ms = await d.call<any>('findMoreSettingsToggle')
    if (ms.ok && !ms.expanded) { await d.call('clickMoreSettingsToggle'); await d.sleep(1200) }
    console.log('vis:', JSON.stringify(await d.call<any>('clickVisibility', '仅自己可见')))

    const btn = await d.call<any>('findSubmitButton')
    console.log('立即投稿:', JSON.stringify(btn))
    if (!btn.ok || !btn.c) throw new Error('没找到投稿按钮')
    await d.clickAt(btn.c, { delayMs: 80 })
    console.log('已点击「立即投稿」，开始观察...')

    for (let t = 0; t <= 90; t += 3) {
      const s = await d.eval<any>(`(() => {
        var txt = (document.body.innerText || '').replace(/\\s+/g, ' ')
        var hit = function (k) { return txt.indexOf(k) >= 0 }
        var sb = null
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) {
          if (walker.currentNode.nodeValue.trim() === '立即投稿') {
            var el = walker.currentNode.parentElement
            if (el) { var r = el.getBoundingClientRect(); sb = { w: Math.round(r.width), h: Math.round(r.height) } }
            break
          }
        }
        return {
          url: location.href.replace('https://member.bilibili.com', '').slice(0, 60),
          cards: document.querySelectorAll('.task').length,
          submitBtn: sb,
          submitKw: hit('立即投稿'),
          waitAuto: hit('等待视频上传完成后自动提交'),
          uploadRow: (txt.match(/\\d+(\\.\\d+)?MB\\/[\\d.]+MB/) || [''])[0],
          success: ['投稿成功', '已提交', '稿件投递成功', '审核中', '继续投稿', '上传完成'].filter(hit),
          snippet: txt.slice(0, 140)
        }
      })()`).catch((e: Error) => ({ error: e.message }))
      console.log(`t=${t}s`, JSON.stringify(s))
      if (t < 90) await d.sleep(3000)
    }
  } finally {
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
