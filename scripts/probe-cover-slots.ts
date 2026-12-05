// 只读探针：打开封面弹窗，dump 每个 image input 属于哪个比例区块（4:3 / 16:9 / 其它）。
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const FILE = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v1.mp4'

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('  [d]', m))
  try {
    await d.waitFor(async () => { await d.ensureAgent(); const p = await d.call<any>('probe'); return p && p.host ? p : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.waitFor(async () => { const r = await d.call<any>('findVideoInput', true); return r.ok && r.primary ? r : null }, { timeoutMs: 45000, intervalMs: 500 })
    await d.setFileToInput([FILE], 'video')
    await d.waitFor(async () => { const r = await d.call<any>('findTitleInput'); return r.ok ? r : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.sleep(1000)

    const entry = await d.call<any>('findCoverEntry')
    await d.sleep(300)
    const fresh = await d.call<any>('findCoverEntry')
    await d.clickAt(fresh.c, { delayMs: 60 })
    await d.waitFor(async () => { const s = await d.call<any>('coverDialogState'); return s.open ? s : null }, { timeoutMs: 20000, intervalMs: 300 })
    console.log('封面弹窗已打开')
    await d.sleep(1500)

    const info = await d.eval<any>(`(() => {
      var norm = function (s) { return (s || '').replace(/\\s+/g, ' ').trim() }
      var rectOf = function (e) { var r = e.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } }
      var all = document.querySelectorAll('input[type="file"]')
      var inputs = []
      for (var i = 0; i < all.length; i++) {
        var inp = all[i]
        var accept = inp.getAttribute('accept') || ''
        // 向上找最近的、含「封面」字样的区块，并记录它的标题文案
        var ctx = []
        var n = inp.parentElement
        for (var k = 0; k < 8 && n; k++) {
          var t = norm(n.textContent).slice(0, 30)
          if (t) ctx.push(n.tagName + '.' + (n.className || '').toString().slice(0, 24) + ' :: ' + t)
          n = n.parentElement
        }
        inputs.push({ i: i, accept: accept.slice(0, 40), rect: rectOf(inp), visible: inp.getBoundingClientRect().width > 0, ctx: ctx.slice(0, 4) })
      }
      // 两个比例区块的标题
      var heads = []
      var labels = ['首页推荐封面', '个人空间封面', '双比例同步']
      var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        var v = norm(walker.currentNode.nodeValue)
        for (var j = 0; j < labels.length; j++) {
          if (v.indexOf(labels[j]) >= 0 && v.length < 40) {
            var el = walker.currentNode.parentElement
            heads.push({ kw: labels[j], text: v.slice(0, 40), tag: el.tagName, cls: (el.className || '').toString().slice(0, 40), rect: el ? rectOf(el) : null })
          }
        }
      }
      // 「上传封面」按钮
      var uploadBtns = []
      var bs = document.querySelectorAll('button, [class*="btn"], [role="button"], div, span')
      for (var m = 0; m < bs.length; m++) {
        if (norm(bs[m].textContent) !== '上传封面') continue
        var rr = bs[m].getBoundingClientRect()
        if (rr.width <= 0) continue
        uploadBtns.push({ tag: bs[m].tagName, cls: (bs[m].className || '').toString().slice(0, 40), rect: rectOf(bs[m]), path: (function () { var p = [], cur = bs[m]; for (var q = 0; q < 4 && cur; q++) { p.push((cur.className || '').toString().slice(0, 24)); cur = cur.parentElement } return p })() })
      }
      var syncBox = null
      var cbs = document.querySelectorAll('input[type="checkbox"], [class*="checkbox"]')
      for (var z = 0; z < cbs.length; z++) {
        var t2 = norm((cbs[z].parentElement || {}).textContent || '')
        if (t2.indexOf('同步') >= 0) { syncBox = { tag: cbs[z].tagName, cls: (cbs[z].className || '').toString().slice(0, 40), text: t2.slice(0, 40), rect: rectOf(cbs[z]) }; break }
      }
      return { inputs: inputs, heads: heads, uploadBtns: uploadBtns, syncBox: syncBox, dialogText: norm((document.querySelector('.cover-editor-head') || {}).parentElement ? document.body.innerText : '').slice(0, 200) }
    })()`)
    console.log(JSON.stringify(info, null, 2))
  } finally {
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
