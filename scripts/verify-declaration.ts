// 在真实投稿页验证创作声明探针：定位/打开/点击/读回（会真实点击，仅用于验证）
import WebSocket from 'ws'
import { PAGE_AGENT_SOURCE } from '../src/main/biliUploader/pageAgent'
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
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function main() {
  const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()
  const conn = await connect(ver.webSocketDebuggerUrl)
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const t = list.find((x: any) => x.type === 'page' && x.url.includes('member.bilibili.com/platform/upload'))
  if (!t) throw new Error('未找到投稿页')
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId: t.id, flatten: true })
  const ev = async (expr: string) => {
    const r = await conn.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
  const call = (m: string, ...a: any[]) => ev(`__biliAgent.${m}(${a.map(x=>JSON.stringify(x)).join(',')})`)
  const click = async (c: any) => {
    const base = { x: c.x, y: c.y, button: 'left', clickCount: 1 }
    await conn.send('Input.dispatchMouseEvent', { ...base, type: 'mouseMoved', buttons: 0 }, sessionId)
    await conn.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: 1 }, sessionId)
    await sleep(60)
    await conn.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 }, sessionId)
  }

  await ev(`(() => { try { delete window.__biliAgent } catch(e) {} ; window.__biliAgent = undefined; return true })()`)
  await ev(`(${PAGE_AGENT_SOURCE.trim()})`)

  console.log('1. findDeclarationLabel:', JSON.stringify(await call('findDeclarationLabel')))
  console.log('2. readDeclaration (初始):', JSON.stringify(await call('readDeclaration')))
  const openers = await call('declarationOpeners')
  console.log('3. declarationOpeners:', JSON.stringify(openers))

  // 逐个 opener 试
  for (const o of openers.openers || []) {
    console.log(`   点击 opener: ${o.tag} at (${o.c.x},${o.c.y})`)
    await click(o.c)
    await sleep(300)
    const opt = await call('findDeclarationOption')
    console.log('   findDeclarationOption:', JSON.stringify(opt))
    if (opt.ok) {
      console.log('   命中选项:', opt.text, '高度', opt.h)
      const picked = await call('clickDeclarationOption')
      console.log('   clickDeclarationOption:', JSON.stringify(picked))
      await sleep(600)
      const after = await call('readDeclaration')
      console.log('4. readDeclaration (点击后):', JSON.stringify(after))
      const still = await call('findDeclarationOption')
      console.log('5. 选项是否仍可见(菜单还开着):', still.ok)
      console.log(after.ok && !still.ok ? '\n>>> 创作声明设置成功，探针修复有效' : '\n>>> 创作声明未成功')
      conn.close()
      process.exit(after.ok && !still.ok ? 0 : 1)
    }
  }
  console.log('\n>>> 所有 opener 都打不开下拉')
  conn.close()
  process.exit(1)
}
main().catch(e => { console.error('失败:', e.message); process.exit(1) })
