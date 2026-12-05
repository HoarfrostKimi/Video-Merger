// 分P 正确入口验证：草稿横幅处理 → 上传 A → 点「添加视频」/「添加分P」看谁真的触发 file chooser
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const TMP = process.env.TEMP || 'C:\\Users\\zxy13\\AppData\\Local\\Temp'
const A = `${TMP}\\bili-part-a.mp4`
const B = `${TMP}\\bili-part-b.mp4`

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('[d]', m))
  try {
    await d.waitFor(async () => {
      const ok = await d.eval<boolean>(`!!document.body && document.readyState !== 'loading'`)
      return ok ? { ok } : null
    }, { timeoutMs: 45000, intervalMs: 500 })
    await d.waitFor(async () => {
      await d.ensureAgent()
      const r = await d.call<{ ok: boolean; primary?: boolean }>('findVideoInput', true)
      return r.ok && r.primary ? r : null
    }, { timeoutMs: 45000, intervalMs: 500 })

    console.log('findRiskCaptcha =', JSON.stringify(await d.call<any>('findRiskCaptcha')))

    // 草稿横幅
    const dlg = await d.call<any>('findDraftResumeDialog')
    console.log('findDraftResumeDialog =', JSON.stringify(dlg))
    if (dlg.ok) {
      await d.clickAt(dlg.c, { delayMs: 60 })
      await d.sleep(1200)
      console.log('已点「不用了」，卡片数:', (await d.call<{ count: number }>('countTaskCards')).count)
    }

    await d.setFileToInput([A], 'video')
    await d.waitFor(async () => {
      const r = await d.call<{ ok: boolean }>('findTitleInput')
      return r.ok ? r : null
    }, { timeoutMs: 120000, intervalMs: 500 })
    await d.sleep(1500)
    console.log('A 上传后卡片数:', (await d.call<{ count: number; texts: string[] }>('countTaskCards')).count)

    await conn.send('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId)
    let chooser: any = null
    const off = conn.on('Page.fileChooserOpened', (p: any) => { chooser = p })

    const btns = await d.eval<any>(`(() => {
      var pick = function (want) {
        var all = document.querySelectorAll('div,span,button,a')
        for (var i = 0; i < all.length; i++) {
          var t = (all[i].textContent || '').replace(/\\s+/g, '')
          if (t !== want) continue
          var r = all[i].getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) continue
          all[i].scrollIntoView({ block: 'center', behavior: 'instant' })
          var r2 = all[i].getBoundingClientRect()
          return { text: want, cls: (all[i].className||'').toString(), x: Math.round(r2.left + r2.width/2), y: Math.round(r2.top + r2.height/2) }
        }
        return null
      }
      return { addVideo: pick('添加视频'), addPart: pick('添加分P') }
    })()`)
    console.log('按钮:', JSON.stringify(btns))

    for (const key of ['addVideo', 'addPart']) {
      const btn = btns[key]
      if (!btn) { console.log(`${key}: 未找到`); continue }
      chooser = null
      await d.clickAt({ x: btn.x, y: btn.y, w: 10, h: 10, visible: true }, { delayMs: 60 })
      for (let i = 0; i < 16 && !chooser; i++) await d.sleep(150)
      console.log(`${key} 点击后 fileChooser:`, chooser ? `backendNodeId=${chooser.backendNodeId}` : '未触发')
      if (chooser) {
        await conn.send('DOM.setFileInputFiles', { files: [B], backendNodeId: chooser.backendNodeId }, sessionId)
        for (let i = 1; i <= 10; i++) {
          await d.sleep(1000)
          const c = await d.call<{ count: number; texts: string[] }>('countTaskCards')
          console.log(`   t=${i}s 卡片=${c.count} ${JSON.stringify(c.texts)}`)
        }
        break
      }
    }
    await conn.send('Page.setInterceptFileChooserDialog', { enabled: false }, sessionId).catch(() => {})
    off()
  } finally {
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
