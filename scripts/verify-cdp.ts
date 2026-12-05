// 联调脚本：验证 CDP 链路、反节流参数、探针注入、真实鼠标事件
// 用法：npx tsx scripts/verify-cdp.ts  （或 node --experimental-strip-types）
import { launchBrowser, openUploadPage, detectBrowser } from '../src/main/biliUploader/browser'
import { Driver } from '../src/main/biliUploader/driver'
import { PAGE_AGENT_SOURCE } from '../src/main/biliUploader/pageAgent'

const log = (m: string) => console.log('[verify]', m)

async function main() {
  const det = detectBrowser()
  log(`探测到浏览器: ${det?.name} → ${det?.exePath}`)
  if (!det) throw new Error('未找到浏览器')

  // 独立 user-data-dir，避免和用户正在跑的浏览器冲突（联调不需要登录态）
  const tmpProfile = `${process.env.TEMP}\\cdp-verify-${Date.now()}`
  log(`联调用独立 profile: ${tmpProfile}`)

  const b = await launchBrowser({
    userDataDir: tmpProfile,
    debugPort: 9444,
    reuseExisting: false,
    startUrl: 'about:blank',
  })
  log(`浏览器就绪 port=${b.port} reused=${b.reused}`)

  const { conn, sessionId, targetId } = await openUploadPage(b.port, 'about:blank')
  log(`CDP 已连接 session=${sessionId.slice(0, 12)}... target=${targetId.slice(0, 12)}...`)

  const d = new Driver(conn, sessionId, log)

  // 1. 探针注入
  await d.ensureAgent()
  const has = await d.eval<boolean>(`typeof window.__biliAgent === 'object'`)
  log(`探针注入: ${has}`)

  const methods = await d.eval<string[]>(`Object.keys(window.__biliAgent)`)
  log(`探针方法数: ${methods.length}`)

  // 2. 反节流验证：在 about:blank 上无法测 hidden，这里用 Emulation 强制验证 CDP 命令可用
  const focus = await conn.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId)
  log(`setFocusEmulationEnabled: ${JSON.stringify(focus)}`)
  try {
    const lc = await conn.send('Page.setWebLifecycleState', { state: 'active' }, sessionId)
    log(`setWebLifecycleState(active): ${JSON.stringify(lc)}`)
  } catch (e) {
    log(`setWebLifecycleState 不支持（可忽略）: ${(e as Error).message}`)
  }

  // 3. Node 侧轮询不受节流影响：验证 300ms 轮询实际间隔
  const ticks: number[] = []
  const t0 = Date.now()
  await d.waitFor(
    async () => { ticks.push(Date.now() - t0); return ticks.length >= 10 ? true : null },
    { timeoutMs: 5000, intervalMs: 100 }
  )
  log(`Node 侧轮询 10 次耗时: ${Date.now() - t0}ms（应约 1000ms，若被节流会远大于此）`)

  // 4. 真实鼠标事件：造一个按钮，验证 click 事件的 isTrusted
  await d.eval(`(() => {
    document.body.innerHTML = '<button id="t" style="position:fixed;left:100px;top:100px;width:200px;height:60px">test</button>'
    window.__clicked = null
    document.getElementById('t').addEventListener('click', (e) => { window.__clicked = { trusted: e.isTrusted, type: e.type } })
  })()`)
  const rect = await d.eval<any>(`(() => { const r = document.getElementById('t').getBoundingClientRect(); return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2), w: r.width, h: r.height, visible: true } })()`)
  await d.clickRect(rect)
  const clicked = await d.eval<any>(`window.__clicked`)
  log(`真实点击结果: ${JSON.stringify(clicked)}（isTrusted 必须为 true）`)
  if (!clicked?.trusted) throw new Error('点击事件 isTrusted=false，说明不是真实输入事件')

  // 5. DOM.setFileInputFiles：造一个 file input，验证磁盘路径直接注入
  const { writeFileSync } = await import('fs')
  const { join } = await import('path')
  const tmpFile = join(process.env.TEMP!, `cdp-verify-${Date.now()}.mp4`)
  writeFileSync(tmpFile, Buffer.alloc(2048, 1))

  await d.eval(`(() => {
    document.body.innerHTML += '<input id="f" type="file" accept="video/mp4" style="position:fixed;left:10px;top:300px">'
    window.__biliAgentInput = document.getElementById('f')
  })()`)
  await d.setFileToInput([tmpFile], 'video')
  const fileInfo = await d.eval<any>(`(() => { const f = document.getElementById('f').files[0]; return f ? { name: f.name, size: f.size } : null })()`)
  log(`setFileInputFiles 结果: ${JSON.stringify(fileInfo)}（应含真实文件名）`)
  if (!fileInfo || !fileInfo.name.endsWith('.mp4')) throw new Error('文件注入失败')

  // 6. 截图
  const shot = await d.screenshot('verify')
  log(`截图: ${shot}`)

  // 7. 页面可见性状态
  const vis = await d.pageVisibility()
  log(`页面状态: ${JSON.stringify(vis)}`)

  // 8. 探针在真实 DOM 上的行为（找不到元素应返回 ok:false 而不是抛错）
  const noInput = await d.call<any>('findVideoInput')
  log(`findVideoInput（无上传区）: ${JSON.stringify(noInput)}`)
  const noVis = await d.call<any>('findVisibility', '仅自己可见')
  log(`findVisibility（无组件）: ${JSON.stringify(noVis)}`)
  const snap = await d.call<any>('snapshot')
  log(`snapshot 字段: ${Object.keys(snap).join(', ')}`)

  conn.close()
  log('✓ 全部验证通过')

  // 清理
  try {
    const { unlinkSync } = await import('fs')
    unlinkSync(tmpFile)
  } catch { /* ignore */ }
  process.exit(0)
}

main().catch((e) => { console.error('[verify] 失败:', e); process.exit(1) })
