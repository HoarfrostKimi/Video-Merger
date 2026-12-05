// 受控实验（端到端）：4:3 传 4:3 图 → 点 16:9 画布切激活 → 传 16:9 图 → 点「完成」。
// 期望：不再弹「检测到个人空间封面（16:9）未修改」，弹窗直接关闭。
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

  const panels = async (tag: string) => {
    const a = await d.call<any>('coverRatioPanel', '43')
    const s = await d.call<any>('coverRatioPanel', '169')
    console.log(`  ▶ ${tag}: 4:3 active=${a.active} | 16:9 active=${s.active}`)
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
    await panels('初始')

    console.log('--- 传 4:3 ---')
    console.log('setCoverSlot(43):', await d.setCoverSlot(frames.ratio43, '43'))
    await panels('传完 4:3')

    console.log('--- 切 16:9 并传 16:9 ---')
    console.log('setCoverSlot(169):', await d.setCoverSlot(frames.ratio169, '169'))
    await panels('传完 16:9')
    await d.screenshot('probe-two-covers-fixed')

    console.log('--- 点「完成」 ---')
    const btn = await d.call<any>('findCoverConfirm')
    await d.clickAt(btn.c, { delayMs: 60 })
    await d.sleep(3000)
    const nm = await d.call<any>('findCoverNotModified')
    const st = await d.call<any>('coverDialogState')
    console.log('未修改确认框:', JSON.stringify(nm))
    console.log('弹窗状态:', JSON.stringify(st))
    if (st.closed) {
      console.log('✅ 封面完成，没有「16:9 未修改」弹框 —— 两张图各传各的成立')
    } else if (nm.present) {
      console.log('❌ 仍弹「16:9 未修改」；手动编辑入口:', JSON.stringify(nm.manual), '同步入口:', JSON.stringify(nm.sync))
      // 走一遍手动编辑兜底，确认它能救回来
      if (nm.manual) {
        await d.clickAt(nm.manual, { delayMs: 60 })
        await d.sleep(1500)
        await panels('点「不同步，手动编辑」后')
        console.log('再传 16:9:', await d.setCoverSlot(frames.ratio169, '169'))
        await d.sleep(2000)
        await panels('再传完 16:9')
        const btn2 = await d.call<any>('findCoverConfirm')
        await d.clickAt(btn2.c, { delayMs: 60 })
        await d.sleep(3000)
        console.log('再点完成 → 弹窗:', JSON.stringify(await d.call<any>('coverDialogState')))
        console.log('再点完成 → 未修改框:', JSON.stringify(await d.call<any>('findCoverNotModified')))
        await d.screenshot('probe-after-manual')
      }
    }
  } finally {
    conn.close()
    cleanupFrames(frames.ratio43, frames.ratio169)
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
