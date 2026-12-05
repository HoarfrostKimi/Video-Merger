import WebSocket from 'ws'
const PORT = 9333
function connect(u: string) {
  return new Promise<any>((res, rej) => {
    const ws = new WebSocket(u, { perMessageDeflate: false })
    let id = 1
    const p = new Map<number, any>()
    ws.on('message', (r: any) => {
      const m = JSON.parse(String(r))
      if (typeof m.id === 'number' && p.has(m.id)) {
        const x = p.get(m.id); p.delete(m.id)
        m.error ? x.rej(new Error(m.error.message)) : x.res(m.result)
      }
    })
    ws.on('open', () => res({
      send(method: string, params: any = {}, sessionId?: string) {
        const i = id++; const q: any = { id: i, method, params }
        if (sessionId) q.sessionId = sessionId
        return new Promise((r, j) => { p.set(i, { res: r, rej: j }); ws.send(JSON.stringify(q)) })
      },
      close: () => ws.close(),
    }))
    ws.on('error', rej)
  })
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()
  const conn = await connect(ver.webSocketDebuggerUrl)
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const t = list.find((x: any) => x.type === 'page' && x.url.includes('member.bilibili.com/platform/upload'))
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId: t.id, flatten: true })
  const ev = async (e: string) => {
    const r = await conn.send('Runtime.evaluate', { expression: e, returnByValue: true }, sessionId)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }

  const S = `(() => {
    const s = document.querySelector('.bcc-select')
    const opts = [...document.querySelectorAll('.bcc-select-option-list *')].filter(function(el){
      return /内容无需标注/.test(el.textContent||'') && (el.textContent||'').length < 20
    })
    const info = function(el){
      const r = el.getBoundingClientRect(); const st = getComputedStyle(el)
      let par = el.parentElement; const chain = []
      for(let i=0;i<4&&par;i++){
        const pr = par.getBoundingClientRect(); const ps = getComputedStyle(par)
        chain.push({cls:(par.className||'').toString().slice(0,50),w:Math.round(pr.width),h:Math.round(pr.height),disp:ps.display,vis:ps.visibility})
        par = par.parentElement
      }
      return {tag:el.tagName,cls:(el.className||'').toString().slice(0,50),w:Math.round(r.width),h:Math.round(r.height),disp:st.display,vis:st.visibility,op:st.opacity,chain:chain}
    }
    return {
      select: s ? {cls:(s.className||'').toString(), html:s.outerHTML.replace(/\\s+/g,' ').slice(0,600)} : null,
      opts: opts.slice(0,3).map(info)
    }
  })()`

  console.log('=== 点击前 ===')
  console.log(JSON.stringify(await ev(S), null, 2))

  const base = { x: 692, y: 851, button: 'left', clickCount: 1 }
  await conn.send('Input.dispatchMouseEvent', { ...base, type: 'mouseMoved', buttons: 0 }, sessionId)
  await conn.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: 1 }, sessionId)
  await sleep(60)
  await conn.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 }, sessionId)
  await sleep(500)

  console.log('=== 点击后 ===')
  console.log(JSON.stringify(await ev(S), null, 2))
  conn.close()
}
main().catch((e) => { console.error('失败:', e.message); process.exit(1) })
