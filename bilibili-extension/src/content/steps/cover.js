// steps/cover.js - Step 6: 视频截帧 + 封面上传与确认（逻辑最重的一步）
import { sleep, waitFor } from '../core/wait.js'
import { findButtonByText, findButtonInScope, findCoverDialog, toClickable, dispatchClickSequence, isToolbarInput } from '../core/find.js'
import { BUTTON_LABELS, TIMEOUTS, SELECTORS } from '../config.js'
import { captureFrameWithWebCodecs } from '../core/webcodecsFrame.js'

/**
 * 从视频文件中截取一帧作为封面图片
 * 错误诊断细化：区分「编码不支持/文件损坏」「视频数据加载卡住」「seek/解码卡住」，
 * 不再笼统报「截帧超时」，方便定位是文件问题还是页面问题
 */
export async function captureFrameFromFile(file, ratio = '4:3') {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video')
    video.src = URL.createObjectURL(file)
    video.muted = true
    video.preload = 'auto'

    let gotMetadata = false
    let seekStarted = false
    let done = false
    let timer = null
    const fail = (msg) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      URL.revokeObjectURL(video.src)
      reject(new Error(msg))
    }
    const succeed = (blob) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      URL.revokeObjectURL(video.src)
      resolve(blob)
    }

    video.addEventListener('loadedmetadata', () => { gotMetadata = true })

    video.addEventListener('loadeddata', () => {
      // 跳到第2秒（或视频长度的一半，取较小值）
      const seekTime = Math.min(2, video.duration / 2)
      video.currentTime = seekTime
      seekStarted = true
    })

    video.addEventListener('seeked', () => {
      const vw = video.videoWidth || 1280
      const vh = video.videoHeight || 720

      // 按比例居中裁剪（默认 4:3，支持 16:9）
      const targetRatio = ratio === '16:9' ? 16 / 9 : 4 / 3
      const videoRatio = vw / vh
      let sx, sy, sw, sh
      if (videoRatio > targetRatio) {
        // 视频更宽，裁剪左右
        sh = vh
        sw = vh * targetRatio
        sx = (vw - sw) / 2
        sy = 0
      } else {
        // 视频更高，裁剪上下
        sw = vw
        sh = vw / targetRatio
        sx = 0
        sy = (vh - sh) / 2
      }

      const canvas = document.createElement('canvas')
      canvas.width = Math.round(sw)
      canvas.height = Math.round(sh)
      const ctx = canvas.getContext('2d')
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height)
      canvas.toBlob((blob) => {
        if (blob) succeed(blob)
        else fail('截帧失败')
      }, 'image/jpeg', 0.9)
    })

    video.addEventListener('error', () => {
      const code = video.error ? video.error.code : '?'
      const reasons = {
        1: '解码失败（编码可能不受浏览器支持，如 H.265/HEVC）',
        2: '网络错误',
        3: '解码被中止',
        4: '格式不支持',
      }
      fail(`视频加载失败: ${reasons[code] || ('错误码 ' + code)}`)
    })

    video.addEventListener('abort', () => fail('视频加载被中止'))

    // 截帧超时：按到达的阶段给出具体诊断（含页面不可见分支）
    timer = setTimeout(() => {
      const phase = document.hidden
        ? '页面不可见（电脑黑屏或窗口最小化），浏览器挂起视频解码'
        : !gotMetadata
          ? '未能获取视频元数据，编码不受浏览器支持或文件损坏'
          : seekStarted
            ? '视频已加载但 seek/解码卡住，可能文件不完整或编码异常'
            : '已获取元数据但视频数据加载卡住，大文件或 moov 元数据在文件末尾'
      fail(`截帧超时: ${phase}`)
    }, TIMEOUTS.frameCapture)
  })
}

/**
 * 智能截帧调度：
 *   1. 优先 WebCodecs（mp4 解封装 + VideoDecoder 解码单帧）——纯解码 API 不进渲染管线，
 *      页面黑屏/锁屏/最小化时照常工作，且不依赖 video 元素的加载时序；
 *   2. WebCodecs 不可用（老浏览器/编码不支持）时回退 <video> 元素方案（仅页面可见时有效）；
 *   3. 页面不可见且 WebCodecs 不可用 → 直接抛错（上层降级为系统推荐封面）。
 */
export async function captureFrameSmart(file, onLog, ratio = '4:3') {
  const hasWebCodecs = typeof window !== 'undefined' &&
    'VideoDecoder' in window && 'EncodedVideoChunk' in window && typeof OffscreenCanvas !== 'undefined'
  if (hasWebCodecs) {
    try {
      const blob = await captureFrameWithWebCodecs(file, 2, 15000, ratio)
      onLog(`（截帧方式: WebCodecs 解码，比例 ${ratio}）`)
      return blob
    } catch (err) {
      onLog(`提示: WebCodecs 截帧不可用(${err.message})，回退 video 元素方案`)
      if (/HEVC|hev1|hvc1|H\.265/i.test(err.message || '')) {
        onLog('提示: 检测到 H.265/HEVC 编码——若 video 回退也不可用，建议切换 CDP 模式（Node ffmpeg 原生支持 HEVC）')
      }
    }
  } else {
    onLog('提示: 当前浏览器不支持 WebCodecs，使用 video 元素截帧')
  }
  if (document.hidden) {
    throw new Error('页面不可见且 WebCodecs 截帧不可用（浏览器挂起 video 元素解码）')
  }
  return captureFrameFromFile(file, ratio)
}

/** 设置文件到 input（浏览器原生 setter，兼容 Vue） */
export function setFileToInput(input, file) {
  const dt = new DataTransfer()
  dt.items.add(file)
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files').set
  if (nativeSetter) {
    nativeSetter.call(input, dt.files)
  } else {
    input.files = dt.files
  }
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  input.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
}

/**
 * 等待封面上传完成。
 * 使用 findCoverDialog() 动态定位弹窗，避免 Vue 重渲染导致引用失效。
 * @param {number} timeout
 * @returns {Promise<boolean>}
 */
export function waitForCoverUploaded(timeout = TIMEOUTS.coverUploaded, signal) {
  const getRoot = () => findCoverDialog() || document
  const isDone = () => {
    const root = getRoot()
    // 仍有"上传中"提示则未完成
    const uploading = Array.from(root.querySelectorAll('*')).some(el => {
      const t = (el.textContent || '')
      return t.length < 30 && (t.includes('上传中') || /上传\s*\d+%/.test(t))
    })
    if (uploading) return false
    // 出现已加载完成的预览图即视为封面已就绪
    // 优先识别本地预览（blob:/data:）：这是我们注入截帧文件后生成的封面预览，
    // 新版「封面制作」编辑器的「智能生成封面」AI 推荐缩略图为 http 图，
    // 若把 http 也当作成功信号会误判，故本地预览优先、http 仅作兜底
    const imgs = root.querySelectorAll('img')
    for (const img of imgs) {
      const src = img.getAttribute('src') || ''
      if (/^(blob:|data:)/.test(src) && img.complete && img.naturalWidth > 50 && img.naturalHeight > 50) return true
    }
    // 兜底：服务端回显的 http 图（部分旧版 UI 上传后无 blob 预览）
    for (const img of imgs) {
      const src = img.getAttribute('src') || ''
      if (/^https?:/.test(src) && img.complete && img.naturalWidth > 50 && img.naturalHeight > 50) return true
    }
    return false
  }
  if (isDone()) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    let timer = null
    const finish = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      obs.disconnect()
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve(val)
    }
    const onAbort = () => finish(false)
    const obs = new MutationObserver(() => { if (isDone()) finish(true) })
    obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'class', 'style'] })
    timer = setTimeout(() => finish(false), timeout)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** 点击「完成」按钮并等待封面弹窗关闭 */
export async function confirmCoverDialog(onLog) {
  // 在当前 DOM 中找到封面弹窗（新版 bcc-dialog 由 findCoverDialog 专门识别，含 footer）
  const dialog = findCoverDialog()
  if (!dialog) {
    onLog('警告: 未检测到封面弹窗，将按全页面范围查找「完成」按钮')
  }

  // 查找确认按钮：
  //   1. 弹窗（或全页面）范围内按候选文案匹配（normalizeText 已兼容「完 成」这类带空格文案）
  //   2. 文案全部落空时按结构兜底：footer 内带 primary 样式的按钮，否则取末位按钮
  //      （B站确认键通常在右下角，不依赖文案可绕开按钮文字改版）
  const findConfirm = () => {
    const dlg = findCoverDialog()
    const root = dlg || document
    for (const lbl of BUTTON_LABELS.coverConfirm) {
      const b = findButtonInScope(lbl, root)
      if (b) return b
    }
    const footer = (dlg || document).querySelector(SELECTORS.coverDialogFooter)
    if (footer) {
      const btns = Array.from(footer.querySelectorAll('button, [role="button"], [class*="button"], [class*="btn"]'))
        .filter((b) => (b.textContent || '').trim().length > 0)
      const primary = btns.find((b) => /primary|submit|confirm|main/i.test((b.className || '').toString()))
      const pick = primary || btns[btns.length - 1]
      if (pick) return toClickable(pick)
    }
    return null
  }

  // 检查按钮是否可用（disabled / aria-disabled / is-disabled / 父级 disabled）
  const isBtnEnabled = (btn) => {
    if (btn.disabled) return false
    if (btn.getAttribute('aria-disabled') === 'true') return false
    if (btn.classList.contains('is-disabled') || btn.classList.contains('disabled')) return false
    // 检查父级（有时 disabled 状态挂在父容器上）
    const parent = btn.closest('[class*="disabled"]')
    if (parent && parent.contains(btn)) return false
    return true
  }

  // 验证弹窗是否真的关闭了（移除 DOM / display:none / visibility:hidden / opacity:0 均视为关闭）
  const isDialogGone = (el) => {
    if (!el || !document.body.contains(el)) return true
    const style = el.style
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return true
    const computed = window.getComputedStyle(el)
    if (computed.display === 'none' || computed.visibility === 'hidden') return true
    return false
  }

  // 新版编辑器关闭信号：封面制作 header 不可见（bcc-dialog 容器可能常驻 DOM，不能只看容器本身）
  const isEditorHeadGone = () => {
    for (const h of document.querySelectorAll(SELECTORS.coverEditorHead)) {
      const rect = h.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) return false
    }
    return true
  }

  const isCoverDialogClosed = () => {
    const cur = findCoverDialog()
    if (!cur) return true
    return isDialogGone(cur) || isEditorHeadGone()
  }

  // 等待确认按钮出现（新版编辑器要等封面处理完才渲染按钮）
  let btn = await waitFor(findConfirm, TIMEOUTS.coverConfirmBtn)
  if (!btn) {
    onLog('提示: 未找到完成按钮')
    // 把 footer 快照打进日志：若再次失败，错误报告里能直接看到按钮区真实结构
    const footer = document.querySelector(SELECTORS.coverDialogFooter)
    onLog(`封面弹窗按钮区: ${footer ? footer.outerHTML.slice(0, 300).replace(/\s+/g, ' ') : '(未找到 footer)'}`)
    throw new Error('未找到封面「完成」按钮（已中止该视频，请手动设置封面）')
  }

  // 最多 3 轮「等按钮可用 → 点击 → 等弹窗关闭」。
  // 每轮重新定位按钮：Vue 重渲染会替换节点，旧引用点击的是已 detach 的元素（点了等于没点）
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) {
      if (isCoverDialogClosed()) {
        onLog('封面弹窗已关闭')
        await sleep(500)
        return
      }
      btn = (await waitFor(findConfirm, 5000)) || btn
    }
    const enabled = await waitFor(() => isBtnEnabled(btn) ? btn : null, TIMEOUTS.coverConfirmEnabled, 500)
    if (!enabled) {
      onLog(`警告: 「完成」按钮 ${TIMEOUTS.coverConfirmEnabled / 1000}s 后仍为禁用状态，强制点击`)
    }
    onLog(attempt === 1 ? '已点击「完成」，等待弹窗关闭...' : `弹窗未关闭，第 ${attempt} 次点击「完成」...`)
    // pointerdown + pointerup + click 完整序列（部分组件只监听 pointer 事件）
    dispatchClickSequence(btn)
    const closed = await waitFor(isCoverDialogClosed, 5000, 250)
    if (closed) {
      onLog('封面弹窗已关闭')
      await sleep(500)
      return
    }
    // 「封面未修改」拦截处理：出现 未修改 提示时点「确认同步」，防止盲点多轮后卡死中止
    if ((document.body.innerText || '').includes('未修改')) {
      const syncBtn = findButtonInScope('确认同步', document)
      if (syncBtn) {
        onLog('检测到「封面未修改」确认提示，点击「确认同步」完成封面')
        dispatchClickSequence(syncBtn)
        const closedAfterSync = await waitFor(isCoverDialogClosed, 5000, 250)
        if (closedAfterSync) {
          onLog('封面弹窗已关闭')
          await sleep(500)
          return
        }
      }
    }
  }
  throw new Error('封面「完成」按钮点击后弹窗未关闭（已中止该视频，请手动设置封面）')
}

/**
 * Step 6: 设置封面（所有视频统一走「视频截帧」封面）
 */
export async function stepSetCover(file, onLog, opts = {}) {
  onLog('设置封面...')

  // ---- 1. 找到封面上传入口按钮 ----
  // 新版 B站投稿页入口按钮文案多次变化：封面设置 → 添加主封面 → 添加封面，
  // 这里按顺序尝试多种候选文案，兼容不同版本的 UI（最新文案置前）
  let coverBtn = null
  for (const label of BUTTON_LABELS.coverEntry) {
    coverBtn = findButtonByText(label)
    if (coverBtn) { onLog(`找到封面入口按钮: 「${label}」`); break }
  }
  if (!coverBtn) {
    onLog('尝试通过页面结构定位封面区域...')
    for (const el of document.querySelectorAll('*')) {
      const directText = Array.from(el.childNodes)
        .filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim()
      if (!BUTTON_LABELS.coverFallbackEntry.includes(directText)) continue
      const parent = el.closest('.el-form-item') || el.parentElement
      if (!parent) break
      coverBtn = parent.querySelector('[style*="cursor: pointer"], [class*="cover"], [class*="btn"]')
      if (coverBtn) break
      for (const item of parent.querySelectorAll('*')) {
        if (item.textContent.includes('封面') || item.textContent.includes('添加主封面') || item.textContent.includes('添加封面')) { coverBtn = item; break }
      }
      break
    }
  }

  if (!coverBtn) {
    // 封面入口找不到：中止该视频（错误包由上层 catch 生成）
    throw new Error('未找到封面入口按钮（已中止该视频，请手动设置封面）')
  }

  // ---- 2. 点击打开弹窗 ----
  const rect = coverBtn.getBoundingClientRect()
  coverBtn.dispatchEvent(new MouseEvent('click', {
    bubbles: true, cancelable: true, view: window,
    clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2
  }))
  onLog('已点击封面入口，等待弹窗...')

  // ---- 3. 等待弹窗出现（使用内容特征检测，兼容 B站 UI 改版）----
  // B站需先获取视频元数据再显示裁剪界面，网络慢时可能需要较长时间
  const waitForDialog = (timeout) => new Promise((resolve) => {
    const check = () => findCoverDialog()
    const existing = check()
    if (existing) return resolve(existing)
    let settled = false
    let timer = null
    const finish = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      obs.disconnect()
      resolve(val)
    }
    const obs = new MutationObserver(() => { const d = check(); if (d) finish(d) })
    obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })
    timer = setTimeout(() => finish(null), timeout)
  })

  let dialog = await waitForDialog(TIMEOUTS.coverDialogFirst)

  if (!dialog) {
    // 重试：再点一次封面按钮并等待
    onLog('封面弹窗未出现，重试(2/3)...')
    coverBtn.dispatchEvent(new MouseEvent('click', {
      bubbles: true, cancelable: true, view: window,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2
    }))
    dialog = await waitForDialog(TIMEOUTS.coverDialogRetry1)
  }

  if (!dialog) {
    // 第三次重试：B站可能因 getMeta 超时而延迟显示
    onLog('封面弹窗仍未出现，重试(3/3)...')
    coverBtn.dispatchEvent(new MouseEvent('click', {
      bubbles: true, cancelable: true, view: window,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2
    }))
    dialog = await waitForDialog(TIMEOUTS.coverDialogRetry2)
  }

  if (!dialog) {
    // 封面弹窗三次尝试后仍未出现：中止该视频
    throw new Error('封面弹窗三次尝试后仍未出现（已中止该视频，请手动设置封面）')
  }
  onLog('封面弹窗已打开')

  // ---- 4. 截帧（WebCodecs 优先：页面黑屏/最小化时也能解码；失败回退 video 元素方案） ----
  let frameBlob
  try {
    frameBlob = await captureFrameSmart(file, onLog, '4:3')
    onLog('视频截帧成功（4:3）')
  } catch (err) {
    // 页面不可见自动降级，或用户显式开启「截帧失败降级系统封面」时降级；降级失败会抛错，不静默提交无封面稿件
    if (document.hidden || (opts && opts.allowSystemFallback)) {
      onLog(`⚠️ 截帧失败（${err.message}），尝试改用系统推荐封面`)
      const ok = await useRecommendedCover(onLog)
      if (!ok) throw new Error('截帧失败且系统推荐封面降级也未成功，已中止该视频')
      return
    }
    throw new Error(`封面截帧失败: ${err.message}（已中止该视频，请手动设置封面）`)
  }

  const coverFile = new File([frameBlob], 'cover.jpg', { type: 'image/jpeg' })
  onLog(`封面文件: ${coverFile.name}, ${(coverFile.size / 1024).toFixed(0)}KB`)

  // ---- 5. 找到封面 file input 并注入截帧文件 ----
  // 新版「封面制作」编辑器中，「上传封面」是一个按钮（点击触发隐藏的 input[type=file]），
  // 不再保证存在「拖拽图片」文案且与按钮同元素，故这里直接定位隐藏的 image file input。
  // 若按 accept 过滤找不到，则在封面弹窗作用域内兜底匹配任意 file input
  // （弹窗范围内只会存在封面图 input，主视频上传 input 在弹窗之外，不会误匹配）。
  // 严格限制在封面弹窗作用域内查找 image input，排除贴纸/滤镜/工具栏输入框（杜绝封面写进贴纸工具）
  const findCoverInput = () => {
    const root = findCoverDialog() || document
    const allInputs = Array.from(root.querySelectorAll('input[type="file"]')).filter((inp) => !isToolbarInput(inp))
    const byAccept = allInputs.find(inp => (inp.getAttribute('accept') || '').toLowerCase().includes('image'))
    if (byAccept) return byAccept
    return allInputs.length ? allInputs[0] : null
  }

  const coverInput = await waitFor(findCoverInput, 8000)
  if (!coverInput) {
    // 封面 input 找不到：中止该视频
    throw new Error('未找到封面 input（已中止该视频，请手动设置封面）')
  }

  onLog(`找到封面 input: accept="${coverInput.getAttribute('accept') || '(无 accept)'}"`)
  setFileToInput(coverInput, coverFile)
  onLog('已设置封面文件，等待上传完成...')

  // ---- 5b. 补齐另一个比例的封面（弹窗内不同比例分别裁图，不再把同一张 4:3 图塞给所有 input） ----
  const imageInputsNow = () => {
    const root = findCoverDialog() || document
    return Array.from(root.querySelectorAll('input[type="file"]'))
      .filter((inp) => !isToolbarInput(inp) && (inp.getAttribute('accept') || '').toLowerCase().includes('image'))
  }
  const is169Input = (inp) => {
    let node = inp
    for (let up = 0; up < 8 && node; up++) {
      const cls = (node.className || '').toString()
      if (/16_9|16-9/.test(cls)) return true
      const txt = (node.textContent || '').replace(/\s+/g, '')
      if (txt.length < 60 && txt.includes('16:9')) return true
      node = node.parentElement
    }
    return false
  }
  const others = imageInputsNow().filter((inp) => inp !== coverInput)
  if (others.length) {
    onLog(`检测到 ${others.length + 1} 个封面比例入口，按各自比例生成并注入...`)
    let cover169File = coverFile
    try {
      const blob169 = await captureFrameSmart(file, onLog, '16:9')
      cover169File = new File([blob169], 'cover-169.jpg', { type: 'image/jpeg' })
    } catch (err) {
      onLog(`提示: 16:9 独立裁图失败（${err.message}），暂以 4:3 图兜底并依赖未修改提示处理`)
    }
    for (const inp of others) {
      setFileToInput(inp, is169Input(inp) ? cover169File : coverFile)
      await sleep(300)
    }
    onLog('双比例封面注入完成')
  } else {
    onLog('提示: 只找到 1 个封面入口，若提交报缺 16:9 封面请手动补一张')
  }

  // ---- 6. 真正等待封面上传完成（动态查询弹窗，避免 Vue 重渲染导致引用失效）----
  const uploaded = await waitForCoverUploaded()
  if (uploaded) {
    onLog('封面上传完成，预览图已显示')
  } else {
    // 超时兜底：宽限一次，仍未完成则视为封面失败，中止该视频
    onLog(`警告: ${TIMEOUTS.coverUploaded / 1000}s 内未确认封面上传完成，再宽限 ${TIMEOUTS.coverGrace / 1000}s...`)
    await sleep(TIMEOUTS.coverGrace)
    const currentDialog = findCoverDialog()
    const root = currentDialog || document
    // 与 waitForCoverUploaded 同构：先 blob/data 后 http 两遍扫描（仅弹窗内接受 http），
    // 避免 AI 推荐缩略图（http）排在前而误判上传成功
    const pickPreview = () => {
      const imgs = root.querySelectorAll('img')
      const loaded = (img) => img.complete && img.naturalWidth > 50 && img.naturalHeight > 50
      for (const img of imgs) {
        const src = img.getAttribute('src') || ''
        if (/^(blob:|data:)/.test(src) && loaded(img)) return img
      }
      if (currentDialog) {
        for (const img of imgs) {
          const src = img.getAttribute('src') || ''
          if (/^https?:/.test(src) && loaded(img)) return img
        }
      }
      return null
    }
    if (!pickPreview()) {
      throw new Error('封面上传未确认完成（已中止该视频，请手动检查封面）')
    }
    onLog('检测到封面预览')
  }

  await confirmCoverDialog(onLog)
}

/**
 * 页面不可见时使用系统推荐封面（不依赖视频解码）。
 * 优先点弹窗内「智能生成/推荐封面」入口；找不到则关闭弹窗跳过封面（B站自动生成封面）。
 * @returns {Promise<boolean>} 是否成功设置了推荐封面
 */
async function useRecommendedCover(onLog) {
  const scope = findCoverDialog() || document
  const recommendLabels = ['智能生成', '智能封面', '推荐封面', 'AI生成', 'AI 生成', '系统推荐', '一键生成', '智能推荐']
  // 弹窗刚开时推荐入口可能尚未渲染，先等它出现（5s），避免直接误判"找不到"
  const findEntry = () => {
    for (const lbl of recommendLabels) {
      const b = findButtonInScope(lbl, scope)
      if (b) return b
    }
    return null
  }
  const btn = await waitFor(findEntry, 5000, 500)
  if (!btn) {
    onLog('警告: 未找到智能推荐封面入口，跳过封面设置（由B站自动生成封面）')
    tryCloseCoverDialog(onLog)
    return false
  }
  onLog(`找到推荐封面入口: 「${recommendLabels.find((l) => findButtonInScope(l, scope))}」`)
  const r = btn.getBoundingClientRect()
  btn.dispatchEvent(new MouseEvent('click', {
    bubbles: true, cancelable: true, view: window,
    clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
  }))
  onLog('已点击推荐封面，等待生成...')
  await sleep(3000)
  try {
    await confirmCoverDialog(onLog)
    return true
  } catch (err) {
    onLog(`警告: 推荐封面确认失败(${err.message})，跳过封面设置`)
    tryCloseCoverDialog(onLog)
    return false
  }
}

/** 尝试关闭封面弹窗（跳过封面设置时用），失败则忽略，不阻塞流程 */
function tryCloseCoverDialog(onLog) {
  try {
    const close = document.querySelector(
      '.cover-editor-head-close, .bcc-dialog__header [class*="close"], [class*="dialog"] [class*="close"], [class*="close-btn"]'
    )
    if (close) {
      const r = close.getBoundingClientRect()
      close.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true, view: window,
        clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
      }))
      onLog('已关闭封面弹窗（跳过封面）')
    } else {
      onLog('提示: 未找到封面弹窗关闭按钮，弹窗将保留')
    }
  } catch (e) {
    onLog('提示: 关闭封面弹窗失败')
  }
}
