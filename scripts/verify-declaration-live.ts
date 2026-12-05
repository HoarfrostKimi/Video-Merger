// 纯 DOM 验证：clickDeclarationOption 能对高度为 0 的 bcc-option 派发完整事件序列
import WebSocket from 'ws'
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const log = (m: string) => console.log('[verify]', m)

async function main() {
  const profile = `${process.env.TEMP}\\cdp-decl-verify-${Date.now()}`
  const b = await launchBrowser({ userDataDir: profile, debugPort: 9446, reuseExisting: false, startUrl: 'about:blank' })
  log(`浏览器就绪 port=${b.port}`)
  const { conn, sessionId } = await openUploadPage(b.port, 'about:blank')
  const d = new Driver(conn, sessionId, log)
  await d.ensureAgent()

  const r = await d.eval<any>(`(() => {
    const host = document.createElement('div')
    host.innerHTML = '<div class="bcc-select"><ul class="bcc-select-option-list"><article class="option-hover-tips"><li class="bcc-option"><span>内容无需标注</span></li></article></ul></div>'
    document.body.appendChild(host)
    const li = host.querySelector('li.bcc-option')
    // 模拟后台节流导致的 h=0
    li.style.height = '0px'
    Object.defineProperty(li, 'getBoundingClientRect', { value: () => ({ left: 100, top: 100, width: 360, height: 0 }) })

    const events = []
    for (const t of ['pointerdown','mousedown','pointerup','mouseup','click']) {
      li.addEventListener(t, () => events.push(t))
    }
    window.__biliAgentOption = li
    const found = __biliAgent.findDeclarationOption()
    const clicked = __biliAgent.clickDeclarationOption()
    host.remove()
    return { found, clicked, events }
  })()`)

  console.log('findDeclarationOption:', JSON.stringify(r.found))
  console.log('clickDeclarationOption:', JSON.stringify(r.clicked))
  console.log('派发出的事件序列:', JSON.stringify(r.events))

  const expected = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
  const ok = r.found.ok && r.clicked.ok && expected.every((e) => r.events.includes(e))
  console.log(ok ? '\n>>> 通过：h=0 的选项也能被找到并收到完整事件序列' : '\n>>> 失败')
  conn.close()
  process.exit(ok ? 0 : 1)
}
main().catch((e) => { console.error('[verify] 失败:', e.message); process.exit(1) })
