// 只读探针：attach 到当前投稿页，dump「立即投稿」按钮的祖先链 + elementFromPoint + 页面提示文案。
import { CdpConnection, fetchBrowserWsUrl, listTargets } from '../src/main/biliUploader/cdp'
import { Driver } from '../src/main/biliUploader/driver'

const PORT = 9333

async function main() {
  const conn = await CdpConnection.connect(await fetchBrowserWsUrl(PORT))
  const targets = await listTargets(PORT)
  const t = targets.find((x) => x.type === 'page' && x.url.includes('member.bilibili.com/platform/upload'))
  if (!t) throw new Error('没找到投稿页 target')
  const { sessionId } = await conn.send<any>('Target.attachToTarget', { targetId: t.id, flatten: true })
  await conn.send('Runtime.enable', {}, sessionId)
  const d = new Driver(conn, sessionId, () => {})

  const info = await d.eval<any>(`(() => {
    var el = null
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) { if (walker.currentNode.nodeValue.trim() === '立即投稿') { el = walker.currentNode.parentElement; break } }
    if (!el) return { ok: false, text: (document.body.innerText || '').slice(0, 200) }
    var rectOf = function (e) { var r = e.getBoundingClientRect(); return { y: Math.round(r.top), x: Math.round(r.left), w: Math.round(r.width), h: Math.round(r.height) } }
    var chain = []
    var n = el
    for (var i = 0; i < 5 && n; i++) {
      chain.push({ tag: n.tagName, cls: (n.className || '').toString().slice(0, 80), rect: rectOf(n),
        disabled: n.disabled === true || (n.getAttribute && n.getAttribute('disabled') !== null),
        aria: n.getAttribute && n.getAttribute('aria-disabled'),
        pe: getComputedStyle(n).pointerEvents })
      n = n.parentElement
    }
    var r0 = el.getBoundingClientRect()
    var cx = Math.round(r0.left + r0.width / 2), cy = Math.round(r0.top + r0.height / 2)
    var top = document.elementFromPoint(cx, cy)
    // 页面提示类元素（toast / message）
    var msgs = []
    var cands = document.querySelectorAll('[class*="message"], [class*="toast"], [class*="tip"], [class*="notice"]')
    for (var k = 0; k < cands.length; k++) {
      var rr = cands[k].getBoundingClientRect()
      if (rr.width > 40 && rr.height > 10) msgs.push({ cls: (cands[k].className || '').toString().slice(0, 50), text: (cands[k].textContent || '').replace(/\\s+/g, ' ').slice(0, 60) })
    }
    return {
      ok: true,
      vh: window.innerHeight, scrollY: window.scrollY,
      point: { cx: cx, cy: cy, hit: top ? { tag: top.tagName, cls: (top.className || '').toString().slice(0, 70), text: (top.textContent || '').replace(/\\s+/g, ' ').slice(0, 30) } : null },
      chain: chain,
      messages: msgs.slice(0, 8),
      formErrors: (function () { var out = []; var e = document.querySelectorAll('[class*="error"], [class*="warn"], [class*="invalid"]'); for (var i = 0; i < e.length; i++) { var rr = e[i].getBoundingClientRect(); if (rr.width > 20) out.push((e[i].textContent || '').replace(/\\s+/g, ' ').slice(0, 50)) } return out.slice(0, 6) })()
    }
  })()`)
  console.log(JSON.stringify(info, null, 2))
  conn.close()
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
