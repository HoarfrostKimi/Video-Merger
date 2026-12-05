// 用真实 B站 投稿页验证「就绪判据」修复是否生效（只读，不点击不改动）
import WebSocket from 'ws'
import { PAGE_AGENT_SOURCE } from '../src/main/biliUploader/pageAgent'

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
  if (!target) throw new Error('未找到投稿页 target')

  const { sessionId } = await conn.send('Target.attachToTarget', { targetId: target.id, flatten: true })

  const ev = async (expr: string) => {
    const r = await conn.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }

  // 注入真实探针。
  // 先清掉页面里可能残留的旧版探针 —— agent 源码开头是 `if (window.__biliAgent) return`，
  // 不清掉的话新探针注入会被早退跳过，验证到的是旧版行为。
  await ev(`(() => { try { delete window.__biliAgent } catch (e) {} ; window.__biliAgent = undefined; return true })()`)
  await ev(`(${PAGE_AGENT_SOURCE.trim()})`)
  const hasAgent = await ev(`typeof window.__biliAgent === 'object'`)
  const version = await ev(`typeof window.__biliAgent.probe().isLoginPage`)
  console.log('探针注入:', hasAgent, '| 新版探针(isLoginPage 字段):', version)

  const probe = await ev(`__biliAgent.probe()`)
  console.log('probe():', JSON.stringify(probe))

  const input = await ev(`__biliAgent.findVideoInput(true)`)
  const loose = await ev(`__biliAgent.findVideoInput(false)`)
  console.log('findVideoInput(true): ', JSON.stringify(input))
  console.log('findVideoInput(false):', JSON.stringify(loose))

  // 复刻 index.ts 的就绪判据（必须命中主上传入口，不能用备用 buploader）
  const ready =
    !probe.isLoginPage &&
    String(probe.host || '').includes('member.bilibili.com') &&
    input.ok === true &&
    input.primary === true

  console.log('')
  console.log('--- 就绪判据逐项 ---')
  console.log((probe.isLoginPage ? 'FAIL' : 'OK  '), '非登录页 (isLoginPage=' + probe.isLoginPage + ')')
  console.log((String(probe.host || '').includes('member.bilibili.com') ? 'OK  ' : 'FAIL'), 'host=' + probe.host)
  console.log((input.ok ? 'OK  ' : 'FAIL'), '视频上传入口存在')
  console.log('')
  console.log(ready ? '>>> 就绪判据通过，修复生效' : '>>> 就绪判据不通过，仍会超时')

  // 旧判据（对照）：标题框
  console.log('')
  console.log('旧判据 titleInputs =', probe.titleInputs, '→', probe.titleInputs > 0 ? '会通过' : '会超时（这就是之前的 bug）')

  conn.close()
  process.exit(ready ? 0 : 1)
}

main().catch((e) => { console.error('验证失败:', e.message); process.exit(1) })
