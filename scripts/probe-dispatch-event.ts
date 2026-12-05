// 诊断+补救：对已设置文件的 input 补派发 change/input 事件，看 B站 是否响应
// 只读之外会派发事件，但不会重复设置文件、不会点击投稿
import WebSocket from 'ws'

const PORT = 9333

function connect(wsUrl: string) {
  return new Promise<any>((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 })
    let id = 1
    const pending = new Map<number, any>()
    ws.on('message', (raw: any) => {
      const msg = JSON.parse(String(raw))
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
      }
    })
    ws.on('open', () => resolve({
      send(method: string, params: any = {}, sessionId?: string) {
        const myId = id++
        const payload: any = { id: myId, method, params }
        if (sessionId) payload.sessionId = sessionId
        return new Promise((r, j) => { pending.set(myId, { resolve: r, reject: j }); ws.send(JSON.stringify(payload)) })
      },
      close: () => ws.close(),
    }))
    ws.on('error', reject)
  })
}

async function main() {
  const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()
  const conn = await connect(ver.webSocketDebuggerUrl)
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const target = list.find((t: any) => t.type === 'page' && t.url.includes('/platform/upload/video/frame'))
  if (!target) throw new Error('未找到投稿页')

  const { sessionId } = await conn.send('Target.attachToTarget', { targetId: target.id, flatten: true })
  const ev = async (expr: string) => {
    const r = await conn.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }

  const before = await ev(`({title: document.querySelectorAll('input[placeholder*="标题"]').length, uploading: /上传中|正在上传/.test(document.body.innerText)})`)
  console.log('派发前:', JSON.stringify(before))

  // 对已有文件的 input 补派发事件（不对输入框再写文件）
  const r = await ev(`(() => {
    const inp = document.querySelector('.bcc-upload-wrapper input[type="file"]')
    if (!inp) return { ok: false, reason: 'no input' }
    if (!inp.files || inp.files.length === 0) return { ok: false, reason: 'no files in input' }
    const opts = { bubbles: true, cancelable: true, composed: true }
    inp.dispatchEvent(new Event('input', opts))
    inp.dispatchEvent(new Event('change', opts))
    return { ok: true, fileName: inp.files[0].name, size: inp.files[0].size }
  })()`)
  console.log('补派发事件:', JSON.stringify(r))

  // 等几秒看 B站 是否响应
  for (let i = 1; i <= 8; i++) {
    await new Promise((r) => setTimeout(r, 1000))
    const s = await ev(`({
      title: document.querySelectorAll('input[placeholder*="标题"]').length,
      uploading: /上传中|正在上传/.test(document.body.innerText),
      percent: (document.body.innerText.match(/(\\d{1,3})\\s*%/) || [])[0] || null,
      url: location.href
    })`)
    console.log(`  +${i}s`, JSON.stringify(s))
    if (s.title > 0 || s.uploading) {
      console.log('>>> B站 已响应！假设成立：CDP setFileInputFiles 缺少事件派发')
      break
    }
  }

  conn.close()
}
main().catch((e) => { console.error('失败:', e.message); process.exit(1) })
