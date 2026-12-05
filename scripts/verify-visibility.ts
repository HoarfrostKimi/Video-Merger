// 真实页面验证：展开「更多设置」→ 设置可见范围 → 读回校验
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const VIDEO = 'C:/Users/zxy13/AppData/Local/Temp/bili-probe-114052.mp4'

async function main() {
  const b = await launchBrowser({
    debugPort: 9333,
    userDataDir: 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile',
    startUrl: PAGE,
  })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('[d]', m))
  try {
    await d.waitForOrThrow(async () => {
      await d.ensureAgent()
      const p = await d.call<any>('probe')
      if (p.isLoginPage || !(p.host || '').includes('member.bilibili.com')) return null
      const inp = await d.call<any>('findVideoInput', true)
      return inp.ok && inp.primary ? inp : null
    }, { timeoutMs: 60000, intervalMs: 500, timeoutMessage: '入口未就绪' })

    const dlg = await d.call<any>('findDraftResumeDialog')
    console.log('草稿询问框:', JSON.stringify(dlg))
    if (dlg.ok) {
      await d.clickAt(dlg.c, { delayMs: 60 })
      await d.sleep(1000)
      console.log('已选「不用了」，草稿提示关闭')
    }

    console.log('上传测试视频...')
    await d.setFileToInput([VIDEO], 'video')
    const formOk = await d.waitFor(async () => {
      const r = await d.call<any>('findTitleInput')
      return r.ok ? r : null
    }, { timeoutMs: 60000, intervalMs: 500 })
    if (!formOk) {
      const st = await d.eval<any>(`(() => {
        var inp = document.querySelector('.bcc-upload-wrapper input[type="file"]')
        return {
          url: location.href,
          inputFiles: inp && inp.files ? Array.prototype.slice.call(inp.files).map(function(f){return f.name+':'+f.size}) : null,
          titleInputs: document.querySelectorAll('input[placeholder*="标题"]').length,
          tasks: document.querySelectorAll('.task').length,
          text: (document.body.innerText || '').replace(/\\s+/g,' ').slice(0, 400)
        }
      })()`)
      console.log('表单未出现的现场:', JSON.stringify(st, null, 2))
      throw new Error('表单未出现')
    }
    console.log('表单已就绪')

    const toggle = await d.call<any>('findMoreSettingsToggle')
    console.log('findMoreSettingsToggle:', JSON.stringify(toggle))
    if (!toggle.ok) throw new Error('未找到更多设置')
    if (!toggle.expanded) {
      await d.call('clickMoreSettingsToggle')
      const diag = await d.eval<any>(`(() => {
        var s = document.querySelector('.setting')
        var t = document.querySelector('.setting') && document.querySelector('.setting').previousElementSibling
        var l = t && t.querySelector('.label')
        var r = l && l.getBoundingClientRect()
        return {
          settingDisplay: s ? getComputedStyle(s).display : null,
          settingStyle: s ? s.getAttribute('style') : null,
          settingCount: document.querySelectorAll('.setting').length,
          labelRect: r ? { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } : null,
          scrollY: window.scrollY,
          innerHeight: window.innerHeight,
          titleHtml: t ? t.outerHTML.replace(/\\s+/g,' ').slice(0, 500) : null
        }
      })()`)
      console.log('点击后诊断:', JSON.stringify(diag, null, 2))
      const ok = await d.waitFor(async () => {
        const r = await d.call<any>('findMoreSettingsToggle')
        return r.ok && r.expanded ? r : null
      }, { timeoutMs: 6000, intervalMs: 250 })
      if (!ok) throw new Error('展开失败')
      console.log('「更多设置」已展开')
    }

    let before = await d.call<any>('findVisibility', '仅自己可见')
    console.log('findVisibility:', JSON.stringify(before))
    if (!before.ok) throw new Error(before.reason || '未找到可见范围')
    if (!before.active) {
      const clicked = await d.call<any>('clickVisibility', '仅自己可见')
      console.log('clickVisibility:', JSON.stringify(clicked))
      const ok = await d.waitFor(async () => {
        const r = await d.call<any>('findVisibility', '仅自己可见')
        return r.ok && r.active ? r : null
      }, { timeoutMs: 5000, intervalMs: 200 })
      if (!ok) {
        const html = await d.eval<any>(`(() => {
          var all = document.querySelectorAll('.check-radio-v2-container')
          var out = []
          for (var i = 0; i < all.length; i++) out.push(all[i].outerHTML.replace(/\s+/g,' ').slice(0, 400))
          var radios = document.querySelectorAll('input[type="radio"]')
          return { containers: out, radioCount: radios.length, radioHtml: radios.length ? radios[0].outerHTML : null, radiosChecked: Array.prototype.slice.call(radios).map(function(r){return r.checked}) }
        })()`)
        console.log('radio 结构:', JSON.stringify(html, null, 2))
        throw new Error('点击后未生效')
      }
    }
    console.log('>>> 可见范围「仅自己可见」设置成功')

    // 顺带看一下终检要用的整块状态
    const final = await d.call<any>('findVisibility', '仅自己可见')
    console.log('终检读回:', JSON.stringify(final))
  } finally {
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
