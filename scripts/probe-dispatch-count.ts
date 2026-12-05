// 受控实验：一次上传到底会被页面记成几张卡片？
// 用法: node out-exp.cjs <mode>   mode = change | inputchange | twice
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { CdpConnection } from '../src/main/biliUploader/cdp'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const FILE = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-probe-1205.mp4'
const mode = (process.argv[2] || 'change') as 'none' | 'change' | 'input' | 'inputchange' | 'twice' | 'chooser'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const ev = (expr: string) =>
    conn.send<{ result: { value?: any } }>('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: false }, sessionId)

  try {
    // 等页面落地
    for (let i = 0; i < 40; i++) {
      const r = await ev(`!!document.body && document.readyState !== 'loading'`)
      if (r.result?.value) break
      await sleep(500)
    }

    // 等主上传 input
    let objectId: string | null = null
    for (let i = 0; i < 60; i++) {
      const r = await conn.send<{ result: { objectId?: string } }>('Runtime.evaluate', {
        expression: `(function(){var e=document.querySelector('.bcc-upload-wrapper input[type="file"]');return e||null})()`,
        returnByValue: false,
      }, sessionId)
      if (r.result?.objectId) { objectId = r.result.objectId; break }
      await sleep(500)
    }
    if (!objectId) throw new Error('未找到主上传 input')
    console.log(`[${mode}] 上传前卡片数 =`, (await ev(`document.querySelectorAll('.task').length`)).result?.value)

    if (mode !== 'chooser') {
      await conn.send('DOM.setFileInputFiles', { files: [FILE], objectId }, sessionId)
    }

    const dispatch = (events: string) =>
      conn.send<{ result: { value?: any } }>('Runtime.callFunctionOn', {
        objectId,
        userGesture: true,
        returnByValue: true,
        functionDeclaration: `function(){
          if (!this.files || this.files.length === 0) return { ok: false, reason: 'files 空' }
          var o = { bubbles: true, cancelable: true, composed: true }
          ${events}
          return { ok: true, n: this.files[0].name }
        }`,
      }, sessionId)

    if (mode === 'chooser') {
      // 复刻生产环境的 file chooser 拦截路径：真实点击 → 浏览器派发 isTrusted 的 change
      await conn.send('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId)
      let chooser: any = null
      const off = conn.on('Page.fileChooserOpened', (p: any) => { chooser = p })
      const rect = await ev(`(function(){
        var w = document.querySelector('.bcc-upload-wrapper')
        var all = w.querySelectorAll('div,span,button')
        for (var i=0;i<all.length;i++){
          var t=(all[i].textContent||'').replace(/\\s+/g,'')
          if (t!=='上传视频'&&t!=='点击上传') continue
          var r=all[i].getBoundingClientRect()
          if(r.width<=0||r.height<=0) continue
          return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}
        }
        return null
      })()`)
      const c = rect.result?.value
      if (!c) throw new Error('未找到上传按钮坐标')
      const base = { x: c.x, y: c.y, button: 'left', clickCount: 1 }
      for (const t of ['mousePressed', 'mouseReleased']) {
        await conn.send('Input.dispatchMouseEvent', { type: t, ...base }, sessionId)
      }
      for (let i = 0; i < 20 && !chooser; i++) await sleep(150)
      console.log('fileChooser 事件:', chooser ? `backendNodeId=${chooser.backendNodeId}` : '未触发')
      if (!chooser) throw new Error('fileChooser 未触发')
      await conn.send('DOM.setFileInputFiles', { files: [FILE], backendNodeId: chooser.backendNodeId }, sessionId)
      await conn.send('Page.setInterceptFileChooserDialog', { enabled: false }, sessionId).catch(() => {})
      off()
      console.log('已通过 file chooser 提交文件（change 由浏览器派发）')
    } else if (mode === 'none') {
      console.log('派发: 不派发，只靠 DOM.setFileInputFiles')
    } else if (mode === 'change') {
      console.log('派发: change ×1')
      await dispatch(`this.dispatchEvent(new Event('change', o))`)
    } else if (mode === 'input') {
      console.log('派发: input ×1')
      await dispatch(`this.dispatchEvent(new Event('input', o))`)
    } else if (mode === 'inputchange') {
      console.log('派发: input + change ×1')
      await dispatch(`this.dispatchEvent(new Event('input', o)); this.dispatchEvent(new Event('change', o))`)
    } else {
      console.log('派发: (input+change) ×2')
      await dispatch(`this.dispatchEvent(new Event('input', o)); this.dispatchEvent(new Event('change', o))`)
      await dispatch(`this.dispatchEvent(new Event('input', o)); this.dispatchEvent(new Event('change', o))`)
    }

    const watch = process.argv.includes('--watch')
    for (let i = 1; i <= 20; i++) {
      await sleep(1000)
      const s = await ev(`(function(){
        var t = document.querySelectorAll('.task')
        var titles = []
        for (var i=0;i<t.length;i++) titles.push((t[i].className||'').toString().replace('task','').trim()+'|'+(t[i].textContent||'').replace(/\\s+/g,' ').slice(0,24))
        var ti = document.querySelector('input.input-val[placeholder*="标题"]')
        return { cards: t.length, titles: titles, titleInput: !!ti, body: (document.body.innerText||'').indexOf('未提交的视频')>=0 }
      })()`)
      const v = s.result?.value
      console.log(`t=${i}s 卡片=${v?.cards} 表单=${v?.titleInput} 弹框=${v?.body} ${JSON.stringify(v?.titles)}`)
      if (v?.titleInput && !watch) break
    }
  } finally {
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
