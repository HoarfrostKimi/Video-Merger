// 只读探针：dump 封面弹窗里「首页推荐封面（4:3）」与「个人空间封面（16:9）」两个面板的真实结构。
// 目标：搞清楚每个面板各自的「上传入口」是什么（按钮 / 拖拽区 / 点击区），以及是否共用同一个 image input。
import { launchBrowser, openUploadPage } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'

const PAGE = 'https://member.bilibili.com/platform/upload/video/frame'
const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const FILE = 'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v1.mp4'

async function main() {
  const b = await launchBrowser({ debugPort: 9333, userDataDir: PROFILE, startUrl: PAGE })
  const { conn, sessionId } = await openUploadPage(b.port, PAGE)
  const d = new Driver(conn, sessionId, (m) => console.log('  [d]', m))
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

    const layout = await d.eval<any>(`(() => {
      var norm = function (s) { return (s || '').replace(/\\s+/g, '') }
      var rectOf = function (e) { var r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] }
      var clsOf = function (e) { return (e.className || '').toString().replace(/\\s+/g, '.').slice(0, 70) }
      var dtext = function (e) {
        var s = ''
        for (var i = 0; i < e.childNodes.length; i++) if (e.childNodes[i].nodeType === 3) s += e.childNodes[i].nodeValue
        return norm(s)
      }
      // 封面弹窗根：从编辑器头往上找到「同时包含两个比例面板」的容器
      var head = document.querySelector('.cover-editor-head')
      var root = head
      while (root && root !== document.body) {
        var tt = (root.textContent || '')
        if (tt.indexOf('个人空间封面') >= 0 && tt.indexOf('上传封面') >= 0) break
        root = root.parentElement
      }
      if (!root) root = document.body

      // 缩进树
      var lines = []
      function walk(el, depth) {
        if (depth > 10) return
        if (!el || el.nodeType !== 1) return
        if (el.id === 'bili-helper-panel') return
        if (el.closest && el.closest('#bili-helper-panel')) return
        var r = el.getBoundingClientRect()
        if (r.width <= 0 && r.height <= 0) return
        var t = dtext(el)
        var extra = ''
        if (el.tagName === 'INPUT') extra = ' input[type=' + (el.getAttribute('type') || '') + '] accept=' + (el.getAttribute('accept') || '').slice(0, 20)
        lines.push('  '.repeat(depth) + '<' + el.tagName.toLowerCase() + '> .' + clsOf(el) + ' ' + JSON.stringify(rectOf(el)) + (t ? ' "' + t.slice(0, 24) + '"' : '') + extra)
        if (lines.length > 700) return
        for (var k = 0; k < el.children.length; k++) walk(el.children[k], depth + 1)
      }
      walk(root, 0)

      // 两个比例标签的锚点及其祖先链
      var anchors = {}
      var labels = ['首页推荐封面（4:3）', '个人空间封面（16:9）', '双比例同步改动', '上传封面', '拖拽图片或点击上传']
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      var n
      while ((n = walker.nextNode())) {
        var v = norm(n.nodeValue)
        for (var j = 0; j < labels.length; j++) {
          if (v !== norm(labels[j])) continue
          var el = n.parentElement
          var chain = []
          var cur = el
          for (var q = 0; q < 9 && cur; q++) { chain.push('<' + cur.tagName.toLowerCase() + '>.' + clsOf(cur) + ' ' + JSON.stringify(rectOf(cur))); cur = cur.parentElement }
          anchors[labels[j]] = chain
        }
      }
      return { lines: lines, anchors: anchors, rootPath: '<' + root.tagName.toLowerCase() + '>.' + clsOf(root) + ' ' + JSON.stringify(rectOf(root)) }
    })()`)

    console.log('=== 弹窗根 ===')
    console.log(layout.rootPath)
    console.log('=== 关键文案的祖先链 ===')
    console.log(JSON.stringify(layout.anchors, null, 1))
    console.log('=== 弹窗缩进树 ===')
    console.log(layout.lines.join('\n'))
  } finally {
    conn.close()
  }
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
