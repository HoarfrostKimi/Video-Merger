// 受控实验：搞清楚怎么把「个人空间封面（16:9）」切成可编辑（active）状态。
// 依次试：点 16:9 画布中心 / 点 .inactive 面板 / 点 16:9 标题文字 / 元素级 click。
// 若都不行：点「完成」→ 在「未修改」弹框里点「不同步，手动编辑」→ 再试上传。
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'
import { captureCoverFrames, cleanupFrames } from '../src/main/biliUploader/frame'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const FILE = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v1.mp4'

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('  [d]', m))
  const frames = await captureCoverFrames(FILE)

  const state = async (tag: string) => {
    const a = await d.call<any>('coverRatioPanel', '43')
    const s = await d.call<any>('coverRatioPanel', '169')
    console.log(`  ▶ ${tag}: 4:3 active=${a.active} | 16:9 active=${s.active} | 同步框=${JSON.stringify(await d.call<any>('coverSyncState'))}`)
    return { a: a.active, s: s.active }
  }

  try {
    await d.waitFor(async () => { await d.ensureAgent(); const p = await d.call<any>('probe'); return p && p.host ? p : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.waitFor(async () => { const r = await d.call<any>('findVideoInput', true); return r.ok && r.primary ? r : null }, { timeoutMs: 45000, intervalMs: 500 })
    await d.setFileToInput([FILE], 'video')
    await d.waitFor(async () => { const r = await d.call<any>('findTitleInput'); return r.ok ? r : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.sleep(1000)
    const fresh = await d.call<any>('findCoverEntry')
    await d.clickAt(fresh.c, { delayMs: 60 })
    await d.waitFor(async () => { const s = await d.call<any>('coverDialogState'); return s.open ? s : null }, { timeoutMs: 20000, intervalMs: 300 })
    await d.sleep(1800)
    console.log('封面弹窗已打开')
    await state('初始')

    console.log('--- 先传 4:3（它本来就是 active） ---')
    console.log('setCoverSlot(43):', await d.setCoverSlot(frames.ratio43, '43'))
    await d.sleep(2000)
    await state('传完 4:3')

    // T1 点 16:9 画布中心
    let s = await d.call<any>('coverRatioPanel', '169')
    console.log('T1 点 16:9 画布中心', JSON.stringify(s.canvas))
    await d.clickAt(s.canvas, { delayMs: 60 })
    await d.sleep(1200)
    if ((await state('T1 之后')).s) return console.log('✅ T1 成功：点画布中心可切换')

    // T2 点 .inactive 面板中心
    const t2 = await d.eval<any>(`(() => {
      var el = document.querySelector('.cover-editor-panel-canvas .inactive')
      if (!el) return null
      var r = el.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), visible: r.width > 0 }
    })()`)
    console.log('T2 点 .inactive 面板中心', JSON.stringify(t2))
    if (t2) await d.clickAt(t2, { delayMs: 60 })
    await d.sleep(1200)
    if ((await state('T2 之后')).s) return console.log('✅ T2 成功：点 .inactive 面板可切换')

    // T3 点 16:9 标题文字
    const t3 = await d.eval<any>(`(() => {
      var els = document.querySelectorAll('.cover-editor-panel-canvas .inactive .cover-editor-panel-canvas-title .text')
      if (!els.length) return null
      var r = els[0].getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), visible: r.width > 0 }
    })()`)
    console.log('T3 点 16:9 标题文字', JSON.stringify(t3))
    if (t3) await d.clickAt(t3, { delayMs: 60 })
    await d.sleep(1200)
    if ((await state('T3 之后')).s) return console.log('✅ T3 成功')

    // T4 元素级 click
    const t4 = await d.eval<any>(`(() => {
      var el = document.querySelector('.cover-editor-panel-canvas .inactive')
      if (!el) return { ok: false }
      el.click()
      var stop = el.querySelector('.canvas-container')
      if (stop) { stop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); stop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); stop.dispatchEvent(new MouseEvent('click', { bubbles: true })) }
      return { ok: true }
    })()`)
    console.log('T4 元素级 click', JSON.stringify(t4))
    await d.sleep(1200)
    if ((await state('T4 之后')).s) return console.log('✅ T4 成功：元素级 click 可切换')

    // T5 走「完成 → 不同步，手动编辑」
    console.log('--- T5 点「完成」，在弹框里选「不同步，手动编辑」 ---')
    const btn = await d.call<any>('findCoverConfirm')
    console.log('完成按钮:', JSON.stringify(btn))
    await d.clickAt(btn.c, { delayMs: 60 })
    await d.sleep(2500)
    const manual = await d.eval<any>(`(() => {
      var norm = function (s) { return (s || '').replace(/\\s+/g, '') }
      var all = document.querySelectorAll('div, span, button, [role="button"]')
      for (var i = 0; i < all.length; i++) {
        if (norm(all[i].textContent) !== '不同步，手动编辑') continue
        var r = all[i].getBoundingClientRect()
        if (r.width <= 0) continue
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), visible: true, cls: (all[i].className || '').toString().slice(0, 40) }
      }
      // 退一步：允许带逗号变体
      for (var k = 0; k < all.length; k++) {
        if (norm(all[k].textContent).indexOf('手动编辑') < 0) continue
        var r2 = all[k].getBoundingClientRect()
        if (r2.width <= 0) continue
        return { x: Math.round(r2.left + r2.width / 2), y: Math.round(r2.top + r2.height / 2), w: Math.round(r2.width), h: Math.round(r2.height), visible: true, cls: (all[k].className || '').toString().slice(0, 40), fuzzy: true }
      }
      return null
    })()`)
    console.log('「不同步，手动编辑」按钮:', JSON.stringify(manual))
    if (manual) {
      await d.clickAt(manual, { delayMs: 60 })
      await d.sleep(2000)
      const st = await state('点「不同步，手动编辑」之后')
      const dlg = await d.call<any>('coverDialogState')
      console.log('弹窗状态:', JSON.stringify(dlg))
      if (st.s) {
        console.log('✅ T5 成功：手动编辑入口把 16:9 切成 active，开始传 16:9')
        console.log('setCoverSlot(169):', await d.setCoverSlot(frames.ratio169, '169'))
        await d.sleep(2500)
        await state('传完 16:9')
        await d.screenshot('probe-manual-169')
        const btn2 = await d.call<any>('findCoverConfirm')
        console.log('再点完成:', JSON.stringify(btn2))
        await d.clickAt(btn2.c, { delayMs: 60 })
        await d.sleep(2500)
        console.log('消息框:', JSON.stringify(await d.call<any>('findMessageBox')))
        console.log('同步确认提示:', JSON.stringify(await d.call<any>('findCoverSyncConfirm')))
        console.log('弹窗状态:', JSON.stringify(await d.call<any>('coverDialogState')))
        await d.screenshot('probe-manual-169-finish')
      } else {
        console.log('❌ 点了「不同步，手动编辑」但 16:9 仍未激活')
      }
    }
  } finally {
    conn.close()
    cleanupFrames(frames.ratio43, frames.ratio169)
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
