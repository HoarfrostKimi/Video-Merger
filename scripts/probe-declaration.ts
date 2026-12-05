// 只读深查：创作声明字段的真实 DOM 结构
import WebSocket from 'ws'
const PORT = 9333
function connect(wsUrl: string) {
  return new Promise<any>((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false })
    let id = 1
    const pending = new Map<number, any>()
    ws.on('message', (raw: any) => {
      const m = JSON.parse(String(raw))
      if (typeof m.id === 'number' && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id)
        m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result)
      }
    })
    ws.on('open', () => resolve({
      send(method: string, params: any = {}, sessionId?: string) {
        const myId = id++; const payload: any = { id: myId, method, params }
        if (sessionId) payload.sessionId = sessionId
        return new Promise((r, j) => { pending.set(myId, { resolve: r, reject: j }); ws.send(JSON.stringify(payload)) })
      }, close: () => ws.close(),
    }))
    ws.on('error', reject)
  })
}
const PROBE = `(() => {
  const norm = (s) => (s || '').replace(/\\s+/g, '')
  const desc = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { tag: el.tagName, cls: (el.className||'').toString().slice(0,80),
      id: el.id, title: el.getAttribute('title'), val: el.value !== undefined ? el.value : null,
      text: norm(el.textContent).slice(0,60), w: Math.round(r.width), h: Math.round(r.height),
      html: el.outerHTML.replace(/\\s+/g,' ').slice(0,260) }
  }
  // 找「创作声明」文本节点
  const hits = []
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null)
  let n
  while ((n = walker.nextNode())) {
    if (!/创作声明/.test(n.nodeValue || '')) continue
    let el = n.parentElement
    const chain = []
    for (let i=0; el && i<5; i++) { chain.push(desc(el)); el = el.parentElement }
    hits.push({ text: norm(n.nodeValue), chain })
    if (hits.length >= 4) break
  }
  // 所有 select 元素
  const sels = [...document.querySelectorAll('select')].map(desc)
  // 所有 option（前20）
  const opts = [...document.querySelectorAll('option')].slice(0,20).map(o => ({ value:o.value, text:norm(o.textContent), selected:o.selected }))
  // 所有含「无需标注」的元素
  const targets = []
  const w2 = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null)
  while ((n = w2.nextNode())) {
    if (!/无需标注|不添加创作声明/.test(n.nodeValue || '')) continue
    targets.push(desc(n.parentElement))
    if (targets.length >= 10) break
  }
  // [class*="select"] 全部命中（看误匹配多少）
  const selCls = [...document.querySelectorAll('[class*="select"]')].slice(0,15).map(desc)
  return { hits, sels, opts, targets, selCls: selCls.map(x=>({tag:x.tag,cls:x.cls,text:x.text})) }
})()`
async function main() {
  const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()
  const conn = await connect(ver.webSocketDebuggerUrl)
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const t = list.find((x: any) => x.type === 'page' && x.url.includes('member.bilibili.com/platform/upload'))
  if (!t) throw new Error('未找到投稿页')
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId: t.id, flatten: true })
  const r = await conn.send('Runtime.evaluate', { expression: PROBE, returnByValue: true }, sessionId)
  console.log(JSON.stringify(r.result.value, null, 2))
  conn.close()
}
main().catch(e => { console.error('失败:', e.message); process.exit(1) })
