// 受控实验：逐步执行填表步骤，每一步后打印卡片数，定位「1 个视频变 3 张卡片」是哪一步造成的。
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'
import { captureCoverFrames, cleanupFrames } from '../src/main/biliUploader/frame'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const FILE = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v1.mp4'

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('   [d]', m))
  const cards = async (tag: string) => {
    const c = await d.call<any>('countTaskCards')
    console.log(`卡片数 @${tag}: ${c.count} ${JSON.stringify(c.texts || [])}`)
  }
  try {
    await d.waitFor(async () => { await d.ensureAgent(); const p = await d.call<any>('probe'); return p && p.host ? p : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.waitFor(async () => { const r = await d.call<any>('findVideoInput', true); return r.ok && r.primary ? r : null }, { timeoutMs: 45000, intervalMs: 500 })
    await cards('上传前')

    await d.setFileToInput([FILE], 'video')
    await d.waitFor(async () => { const r = await d.call<any>('findTitleInput'); return r.ok ? r : null }, { timeoutMs: 60000, intervalMs: 500 })
    await d.sleep(1500)
    await cards('上传后+表单就绪')

    // 标题
    const t = await d.call<any>('setTitle', 'probe-cover-cards')
    console.log('setTitle:', JSON.stringify(t))
    await cards('填标题后')

    // 创作声明
    const label = await d.call<any>('findDeclarationLabel')
    console.log('declLabel ok=', label.ok)
    const { openers } = await d.call<any>('declarationOpeners')
    console.log('openers:', openers.length)
    if (openers.length) {
      await d.clickAt(openers[0].c, { delayMs: 50 })
      await d.sleep(1200)
      const picked = await d.call<any>('clickDeclarationOption')
      console.log('picked:', JSON.stringify(picked))
    }
    await d.sleep(1200)
    await cards('创作声明后')

    // 可见范围
    const ms = await d.call<any>('findMoreSettingsToggle')
    console.log('moreSettings:', JSON.stringify(ms).slice(0, 120))
    if (ms.ok && !ms.expanded) {
      await d.call('clickMoreSettingsToggle')
      await d.sleep(1200)
    }
    const cv = await d.call<any>('clickVisibility', '仅自己可见')
    console.log('clickVisibility:', JSON.stringify(cv).slice(0, 120))
    await d.sleep(1000)
    await cards('可见范围后')

    // 封面
    const frames = await captureCoverFrames(FILE)
    console.log('截帧:', frames.ratio43, frames.ratio169)
    const entry = await d.call<any>('findCoverEntry')
    console.log('coverEntry:', JSON.stringify(entry).slice(0, 120))
    await d.sleep(300)
    const fresh = await d.call<any>('findCoverEntry')
    await d.clickAt(fresh.c, { delayMs: 60 })
    const opened = await d.waitFor(async () => { const s = await d.call<any>('coverDialogState'); return s.open ? s : null }, { timeoutMs: 20000, intervalMs: 300 })
    console.log('封面弹窗:', !!opened)
    await cards('打开封面弹窗后')

    const inputs = await d.call<any>('findCoverInputs')
    console.log('封面 input 数:', inputs.count)
    const files = [frames.ratio43, frames.ratio169]
    for (let i = 0; i < Math.min(inputs.count, 2); i++) {
      await d.setFileToInput([files[i]], 'cover', i)
      await d.sleep(1500)
      console.log(`注入封面 ${i + 1} 后:`)
      await cards(`注入封面 ${i + 1}`)
    }

    const up = await d.call<any>('coverUploaded')
    console.log('封面上传:', JSON.stringify(up))
    await d.sleep(2000)
    await cards('封面上传完成')
    cleanupFrames(frames.ratio43, frames.ratio169)
  } finally {
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
