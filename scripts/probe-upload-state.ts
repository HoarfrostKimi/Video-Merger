// 只读探查：当前 CDP 投稿页跑到哪一步了（不点击、不修改页面）
import WebSocket from 'ws'

const PORT = 9333

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 })
    let id = 1
    const pending = new Map()
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw))
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const { resolve: r, reject: j } = pending.get(msg.id)
        pending.delete(msg.id)
        msg.error ? j(new Error(msg.error.message)) : r(msg.result)
      }
    })
    ws.on('open', () => resolve({
      send(method, params = {}, sessionId) {
        const myId = id++
        const payload = { id: myId, method, params }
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
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const txt = norm(document.body.innerText || '')

  // 标题框
  const titleEl = document.querySelector('input[placeholder*="标题"], textarea[placeholder*="标题"]')
  // 可见范围选中项
  let visSel = null
  for (const c of document.querySelectorAll('.check-radio-v2-container')) {
    const name = c.querySelector('.check-radio-v2-name')
    const active = c.classList.contains('active') || c.classList.contains('checked') ||
      (c.querySelector('.check-radio-v2-box') || {}).classList?.contains('checked')
    if (active && name) { visSel = norm(name.textContent); break }
  }
  // 投稿按钮
  let submit = null
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null)
  let n
  while ((n = walker.nextNode())) {
    if (norm(n.nodeValue) === '立即投稿') {
      let el = n.parentElement
      for (let i = 0; i < 6 && el; i++) {
        if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') {
          const dis = el.disabled || el.getAttribute('aria-disabled') === 'true' || /disabled/.test(el.className || '')
          submit = { found: true, enabled: !dis, visible: vis(el) }
          break
        }
        el = el.parentElement
      }
      break
    }
  }
  // 上传进度 / 队列
  const pct = (document.body.innerText.match(/(\\d{1,3})\\s*%/) || [])[0] || null
  const uploading = /上传中|正在上传/.test(txt)
  const done = /上传完成|上传成功/.test(txt)
  // 视频卡片（队列里的文件）
  const fileInputs = document.querySelectorAll('input[type="file"]').length
  // 封面弹窗
  const coverHead = [...document.querySelectorAll('.cover-editor-head')].some(vis)
  // 报错
  const errs = []
  for (const el of document.querySelectorAll('[class*="error"], [class*="tip"], [class*="warn"]')) {
    const t = norm(el.textContent)
    if (t && t.length < 40 && /必填|请上传|请填写|不能为空|请选择|失败/.test(t) && vis(el)) errs.push(t)
    if (errs.length >= 6) break
  }
  return {
    url: location.href,
    hidden: document.hidden,
    titleValue: titleEl ? titleEl.value : '(无标题框)',
    visibilitySelected: visSel || '(未选中任何项)',
    submit,
    uploadPercent: pct,
    uploading,
    uploadDone: done,
    fileInputCount: fileInputs,
    coverDialogOpen: coverHead,
    errors: errs,
    bodySnippet: txt.slice(0, 400),
  }
})()`

async function main() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/version`)
  const { webSocketDebuggerUrl } = await res.json()
  const conn = await connect(webSocketDebuggerUrl)

  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const target = list.find((t) => t.type === 'page' && t.url.includes('/platform/upload/video/frame'))

  if (!target) {
    console.log('未找到投稿页 target。当前页面：')
    for (const t of list.filter((x) => x.type === 'page')) console.log(' -', t.url)
    conn.close()
    return
  }

  const { sessionId } = await conn.send('Target.attachToTarget', { targetId: target.id, flatten: true })
  const r = await conn.send('Runtime.evaluate', { expression: PROBE, returnByValue: true }, sessionId)
  console.log(JSON.stringify(r.result.value, null, 2))
  conn.close()
}

main().catch((e) => { console.error('探查失败:', e.message); process.exit(1) })
