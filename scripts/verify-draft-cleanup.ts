// 验证：草稿恢复弹框能被检测并清空，上传后只剩 1 个卡片
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const VIDEO = 'C:/Users/zxy13/AppData/Local/Temp/bili-probe-1205.mp4'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'

async function ready(d: Driver) {
  await d.waitForOrThrow(async () => {
    await d.ensureAgent()
    const p = await d.call<any>('probe')
    if (p.isLoginPage || !(p.host || '').includes('member.bilibili.com')) return null
    const inp = await d.call<any>('findVideoInput', true)
    return inp.ok && inp.primary ? inp : null
  }, { timeoutMs: 60000, intervalMs: 500, timeoutMessage: '入口未就绪' })
}

/** 复刻 uploader.dismissDraftRecovery 的轮询逻辑 */
async function dismiss(d: Driver) {
  for (let round = 1; round <= 3; round++) {
    const dlg = await d.call<any>('findDraftResumeDialog')
    console.log(`  轮次 ${round} 弹框:`, JSON.stringify(dlg))
    if (dlg.present) {
      if (!dlg.ok) return
      await d.clickAt(dlg.c, { delayMs: 60 })
      await d.waitFor(async () => {
        const r = await d.call<any>('findDraftResumeDialog')
        return r.present ? null : r
      }, { timeoutMs: 5000, intervalMs: 250 })
      console.log('  已选「不用了」')
      return
    }
    if (round < 3) await d.sleep(800)
  }
}

async function stage1MakeDraft() {
  console.log('=== 阶段1：制造一个未提交草稿 ===')
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, () => {})
  try {
    await ready(d)
    await dismiss(d)
    await d.setFileToInput([VIDEO], 'video')
    await d.waitForOrThrow(async () => {
      const r = await d.call<any>('findTitleInput')
      return r.ok ? r : null
    }, { timeoutMs: 60000, intervalMs: 500, timeoutMessage: '表单未出现' })
    const cards = await d.call<any>('countTaskCards')
    console.log('  草稿卡片:', JSON.stringify(cards))
  } finally {
    // 必须真正关掉浏览器，草稿才会落盘到本地存储，也才能验证重新打开时的恢复弹框
    await conn.send('Browser.close').catch(() => {})
    conn.close()
  }
}

async function stage2VerifyCleanup() {
  console.log('=== 阶段2：重新打开，验证草稿被清空且只上传 1 个 ===')
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, () => {})
  try {
    await ready(d)
    const before = await d.call<any>('countTaskCards')
    console.log('  清理前卡片:', JSON.stringify(before))
    await dismiss(d)
    await d.sleep(1000)
    const after = await d.call<any>('countTaskCards')
    console.log('  清理后卡片:', JSON.stringify(after))
    if (after.count > 0) throw new Error(`草稿未清空，仍有 ${after.count} 个卡片`)

    await d.setFileToInput([VIDEO], 'video')
    await d.waitForOrThrow(async () => {
      const r = await d.call<any>('findTitleInput')
      return r.ok ? r : null
    }, { timeoutMs: 60000, intervalMs: 500, timeoutMessage: '表单未出现' })
    const cards = await d.call<any>('countTaskCards')
    console.log('  上传后卡片:', JSON.stringify(cards))
    if (cards.count !== 1) throw new Error(`期望 1 个卡片，实际 ${cards.count}`)
    console.log('>>> 草稿清理 + 单卡片校验通过')
  } finally {
    conn.close()
  }
}

async function main() {
  await stage1MakeDraft()
  console.log('等待浏览器退出...')
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500))
    try {
      await fetch('http://127.0.0.1:9333/json/version', { signal: AbortSignal.timeout(500) })
    } catch {
      break
    }
  }
  await stage2VerifyCleanup()
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
