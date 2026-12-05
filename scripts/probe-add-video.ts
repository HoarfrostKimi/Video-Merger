// 探针：验证「添加视频」能不能把第 2 个视频加进**同一个稿件**（分P），而不是新开稿件。
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const V1 = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v1.mp4'
const V2 = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v2.mp4'

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('  [d]', m))

  const cards = async (tag: string) => {
    const c = await d.call<any>('countTaskCards')
    console.log(`卡片 @${tag}: ${c.count} ${JSON.stringify(c.texts || [])}`)
  }

  try {
    await d.waitFor(async () => { await d.ensureAgent(); const p = await d.call<any>('probe'); return p && p.host ? p : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.waitFor(async () => { const r = await d.call<any>('findVideoInput', true); return r.ok && r.primary ? r : null }, { timeoutMs: 45000, intervalMs: 500 })
    await cards('起点')

    console.log('--- 传第 1 个 ---')
    await d.setFileToInput([V1], 'video')
    await d.waitFor(async () => { const r = await d.call<any>('findTitleInput'); return r.ok ? r : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.sleep(2000)
    await cards('第 1 个之后')

    // 「添加视频」按钮
    const addBtn = await d.eval<any>(`(() => {
      var norm = function (s) { return (s || '').replace(/\\s+/g, '') }
      var all = document.querySelectorAll('div, span, button, [role="button"], a')
      for (var i = 0; i < all.length; i++) {
        if (norm(all[i].textContent) !== '添加视频') continue
        if (all[i].closest && all[i].closest('.task')) continue
        var r = all[i].getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) continue
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), visible: true, cls: (all[i].className || '').toString().slice(0, 50), tag: all[i].tagName }
      }
      return null
    })()`)
    console.log('「添加视频」按钮:', JSON.stringify(addBtn))

    console.log('--- 点「添加视频」并拦 chooser 塞第 2 个文件 ---')
    await d.conn.send('Page.setInterceptFileChooserDialog', { enabled: true }, d.sessionId)
    let chooser: any = null
    const off = d.conn.on('Page.fileChooserOpened', (p: any, sid?: string) => { if (!sid || sid === d.sessionId) chooser = p })
    try {
      if (addBtn) await d.clickAt(addBtn, { delayMs: 60 })
      for (let i = 0; i < 24 && !chooser; i++) await d.sleep(150)
      if (chooser?.backendNodeId) {
        console.log('✅ 点「添加视频」弹出了 file chooser')
        await d.conn.send('DOM.setFileInputFiles', { files: [V2], backendNodeId: chooser.backendNodeId }, d.sessionId)
        console.log('已设置第 2 个文件')
      } else {
        console.log('❌ 点「添加视频」没弹 chooser，改试直接点上传区')
        await d.conn.send('Page.setInterceptFileChooserDialog', { enabled: false }, d.sessionId).catch(() => {})
        await d.setFileToInput([V2], 'video')
      }
    } finally {
      off()
      await d.conn.send('Page.setInterceptFileChooserDialog', { enabled: false }, d.sessionId).catch(() => {})
    }

    for (let i = 1; i <= 6; i++) {
      await d.sleep(4000)
      await cards(`添加后 ${i * 4}s`)
    }

    const detail = await d.eval<any>(`(() => {
      var norm = function (s) { return (s || '').replace(/\\s+/g, ' ').trim() }
      var out = []
      var cards = document.querySelectorAll('.task')
      for (var i = 0; i < cards.length; i++) {
        var inputs = cards[i].querySelectorAll('input[type="text"], input:not([type]), textarea')
        var vals = []
        for (var k = 0; k < inputs.length; k++) vals.push({ ph: inputs[k].getAttribute('placeholder') || '', v: inputs[k].value || '' })
        out.push({ i: i, text: norm(cards[i].innerText).slice(0, 60), inputs: vals })
      }
      var titleEl = document.querySelector('input[placeholder*="标题"], textarea[placeholder*="标题"]')
      return { cards: out, mainTitle: titleEl ? titleEl.value : null, bodyText: norm(document.body.innerText).slice(0, 400) }
    })()`)
    console.log('卡片细节:', JSON.stringify(detail, null, 1))
    await d.screenshot('probe-add-video')
  } finally {
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
