// 只读深查：file input 是否真的拿到了文件 + B站 是否响应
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

const PROBE = `(() => {
  const norm = (s) => (s || '').replace(/\\s+/g, '')
  const inputs = [...document.querySelectorAll('input[type="file"]')].map((el, i) => {
    const fs = [...(el.files || [])].map(f => ({ name: f.name, size: f.size, type: f.type }))
    const r = el.getBoundingClientRect()
    return {
      i, accept: el.getAttribute('accept') || '',
      cls: (el.className || '').toString().slice(0, 60),
      parentCls: (el.parentElement?.className || '').toString().slice(0, 80),
      wrapperCls: el.closest('.bcc-upload-wrapper') ? '.bcc-upload-wrapper' : null,
      inWrapper: !!el.closest('.bcc-upload-wrapper'),
      files: fs,
      visible: r.width > 0 && r.height > 0,
      disabled: el.disabled,
      outerStart: el.outerHTML.slice(0, 220).replace(/\\s+/g, ' '),
    }
  })
  const txt = norm(document.body.innerText || '')
  return {
    url: location.href,
    titleInputs: document.querySelectorAll('input[placeholder*="标题"], textarea[placeholder*="标题"]').length,
    inputs,
    uploading: /上传中|正在上传|上传进度/.test(txt),
    percent: (document.body.innerText.match(/(\\d{1,3})\\s*%/) || [])[0] || null,
    hasUploadBtn: !!document.querySelector('button, [class*="btn"]') && /上传视频/.test(txt),
    snippet: txt.slice(0, 300),
  }
})()`

async function main() {
  const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()
  const conn = await connect(ver.webSocketDebuggerUrl)
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const target = list.find((t: any) => t.type === 'page' && t.url.includes('/platform/upload/video/frame'))
  if (!target) throw new Error('未找到投稿页')

  const { sessionId } = await conn.send('Target.attachToTarget', { targetId: target.id, flatten: true })
  const r = await conn.send('Runtime.evaluate', { expression: PROBE, returnByValue: true }, sessionId)
  const v = r.result.value
  console.log('URL:', v.url)
  console.log('标题框数量:', v.titleInputs)
  console.log('正在上传:', v.uploading, '| 进度:', v.percent)
  console.log('')
  console.log('=== file inputs ===')
  for (const i of v.inputs) {
    console.log(`[${i.i}] accept=${i.accept.slice(0, 60)}`)
    console.log(`     inWrapper=${i.inWrapper} parent=${i.parentCls}`)
    console.log(`     files=${JSON.stringify(i.files)}`)
    console.log(`     html=${i.outerStart}`)
  }
  console.log('')
  console.log('页面文本片段:', v.snippet)
  conn.close()
}
main().catch((e) => { console.error('失败:', e.message); process.exit(1) })
