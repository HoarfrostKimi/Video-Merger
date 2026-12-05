// 只读探针：attach 到当前已存在的投稿页（不新建、不清存储），
// 量一下「立即投稿」按钮到底在哪个坐标、视口多高、为什么点不到。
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
  await d.ensureAgent()

  const info = await d.eval<any>(`(() => {
    var vh = window.innerHeight, vw = window.innerWidth
    var el = null
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      if (walker.currentNode.nodeValue.trim() === '立即投稿') { el = walker.currentNode.parentElement; break }
    }
    var rectOf = function (e) { var r = e.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } }
    // 找出滚动容器：谁在滚
    var scrollers = []
    var nodes = document.querySelectorAll('div')
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i]
      if (n.scrollHeight > n.clientHeight + 40 && n.clientHeight > 200) {
        scrollers.push({ cls: (n.className || '').toString().slice(0, 50), st: n.scrollTop, sh: n.scrollHeight, ch: n.clientHeight })
      }
    }
    return {
      viewport: { vw: vw, vh: vh },
      docScroll: { top: window.scrollY, docH: document.documentElement.scrollHeight, bodyH: document.body.scrollHeight },
      btn: el ? { tag: el.tagName, cls: (el.className || '').toString().slice(0, 60), rect: rectOf(el), text: (el.textContent || '').trim().slice(0, 20) } : null,
      btnParent: el && el.parentElement ? { tag: el.parentElement.tagName, cls: (el.parentElement.className || '').toString().slice(0, 60), rect: rectOf(el.parentElement) } : null,
      scrollers: scrollers.slice(0, 6),
      cards: document.querySelectorAll('.task').length
    }
  })()`)
  console.log(JSON.stringify(info, null, 2))

  // 试着滚到底再看
  const after = await d.eval<any>(`(() => {
    window.scrollTo(0, document.documentElement.scrollHeight)
    var el = null
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      if (walker.currentNode.nodeValue.trim() === '立即投稿') { el = walker.currentNode.parentElement; break }
    }
    if (el) el.scrollIntoView({ block: 'end', inline: 'center', behavior: 'instant' })
    var r = el ? el.getBoundingClientRect() : null
    return { scrollY: window.scrollY, vh: window.innerHeight, rect: r ? { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } : null }
  })()`)
  console.log('滚动后:', JSON.stringify(after))
  conn.close()
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
