// 受控实验：上传→填表→(A) 量按钮几何 →(B) 真实坐标点击是否生效 →(C) 不生效时用 element.click() 是否生效
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const FILE = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v1.mp4'

const FIND = `(() => {
  var el = null
  var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    if (walker.currentNode.nodeValue.trim() === '立即投稿') { el = walker.currentNode.parentElement; break }
  }
  if (!el) return { ok: false }
  var r = el.getBoundingClientRect()
  return { ok: true, tag: el.tagName, cls: (el.className || '').toString().slice(0, 60),
    x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
    vh: window.innerHeight, vw: window.innerWidth, scrollY: window.scrollY }
})()`

async function state(d: Driver) {
  return d.eval<any>(`(() => {
    var txt = (document.body.innerText || '').replace(/\\s+/g, ' ')
    return {
      url: location.href.replace('https://member.bilibili.com', '').slice(0, 50),
      cards: document.querySelectorAll('.task').length,
      submitKw: txt.indexOf('立即投稿') >= 0,
      waitAuto: txt.indexOf('等待视频上传完成后自动提交') >= 0,
      kw: ['投稿成功', '已提交', '审核中', '上传完成', '继续投稿'].filter(function (k) { return txt.indexOf(k) >= 0 }),
      snippet: txt.slice(0, 100)
    }
  })()`)
}

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('   [d]', m))
  try {
    await d.waitFor(async () => { await d.ensureAgent(); const p = await d.call<any>('probe'); return p && p.host ? p : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.waitFor(async () => { const r = await d.call<any>('findVideoInput', true); return r.ok && r.primary ? r : null }, { timeoutMs: 45000, intervalMs: 500 })
    await d.setFileToInput([FILE], 'video')
    await d.waitFor(async () => { const r = await d.call<any>('findTitleInput'); return r.ok ? r : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.sleep(1200)
    await d.call('setTitle', 'probe-submit-geometry')
    const { openers } = await d.call<any>('declarationOpeners')
    if (openers.length) { await d.clickAt(openers[0].c, { delayMs: 50 }); await d.sleep(1200); await d.call('clickDeclarationOption'); await d.sleep(900) }
    const ms = await d.call<any>('findMoreSettingsToggle')
    if (ms.ok && !ms.expanded) { await d.call('clickMoreSettingsToggle'); await d.sleep(1200) }
    await d.call('clickVisibility', '仅自己可见')
    await d.sleep(800)

    const g = await d.eval<any>(FIND)
    console.log('A. 按钮几何:', JSON.stringify(g))
    await d.sleep(300)
    const g2 = await d.eval<any>(FIND)
    console.log('A2. findSubmitButton 走一遍:', JSON.stringify(await d.call<any>('findSubmitButton')))

    console.log('B. 用 findSubmitButton 给的坐标点一次（复现生产路径）')
    const btn = await d.call<any>('findSubmitButton')
    if (btn.ok && btn.c) {
      try { await d.clickAt(btn.c, { delayMs: 80 }); console.log('   已点击', JSON.stringify(btn.c)) } catch (e) { console.log('   点击抛错:', (e as Error).message) }
    }
    await d.sleep(6000)
    console.log('   6s 后:', JSON.stringify(await state(d)))

    const g3 = await d.eval<any>(FIND)
    console.log('C. 再量一次:', JSON.stringify(g3))
    if (g3.ok) {
      console.log('   改用 element.click()')
      const clicked = await d.eval<any>(`(() => {
        var el = null
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) { if (walker.currentNode.nodeValue.trim() === '立即投稿') { el = walker.currentNode.parentElement; break } }
        if (!el) return { ok: false }
        el.click()
        return { ok: true, cls: (el.className || '').toString().slice(0, 60) }
      })()`)
      console.log('   element.click():', JSON.stringify(clicked))
    }
    await d.sleep(6000)
    console.log('   6s 后:', JSON.stringify(await state(d)))
    await d.sleep(6000)
    console.log('   12s 后:', JSON.stringify(await state(d)))
  } finally {
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
