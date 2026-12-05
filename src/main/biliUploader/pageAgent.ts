// pageAgent.ts - 注入到 B站投稿页的「只读探针 + 动作原语」
//
// 设计原则（这是 A 方案能抗节流的关键）：
//   页面侧**不做任何等待**。所有等待/重试/超时判定都在 Node 侧用 setTimeout 轮询，
//   通过 Runtime.evaluate 反复调用这里的同步函数。Node 的 timer 永不被浏览器节流，
//   所以黑屏、最小化、显示器关闭都不再影响流程。
//   页面侧只负责：查 DOM、返回可序列化的数据（rect / text / flag）、执行瞬时动作。

/** 注入到页面执行的脚本源码（字符串，运行时通过 Runtime.evaluate 注入） */
export const PAGE_AGENT_SOURCE = String.raw`
(function () {
  if (window.__biliAgent) return

  var PANEL_ID = 'bili-helper-panel'

  function norm(s) { return (s || '').replace(/\s+/g, '') }

  function isSelfPanel(el) {
    return !!(el && (el.id === PANEL_ID || (el.closest && el.closest('#' + PANEL_ID))))
  }

  function isVisible(el) {
    if (!el) return false
    var r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return false
    var node = el
    for (var i = 0; i < 10 && node && node !== document.body; i++) {
      var s = window.getComputedStyle(node)
      if (s.display === 'none' || s.visibility === 'hidden') return false
      node = node.parentElement
    }
    return true
  }

  /** 元素中心点坐标（供 Node 侧发真实鼠标事件） */
  function centerOf(el) {
    var r = el.getBoundingClientRect()
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      w: Math.round(r.width),
      h: Math.round(r.height),
      visible: r.width > 0 && r.height > 0,
    }
  }

  function directTextOf(el) {
    var s = ''
    for (var i = 0; i < el.childNodes.length; i++) {
      var n = el.childNodes[i]
      if (n.nodeType === 3) s += n.nodeValue
    }
    return s.trim()
  }

  /** 按直接文本精确匹配最内层元素（TreeWalker，避免全页遍历） */
  function findExactText(text, root) {
    var target = norm(text)
    if (!target) return null
    var scope = root || document.body
    var walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null)
    var best = null
    var node
    while ((node = walker.nextNode())) {
      var raw = node.nodeValue
      if (!raw || !raw.trim()) continue
      if (raw.indexOf(target) === -1 && raw.trim().length > target.length + 8) continue
      var el = node.parentElement
      if (!el || isSelfPanel(el)) continue
      if (norm(directTextOf(el)) !== target) continue
      if (!best || el.childNodes.length < best.childNodes.length) best = el
    }
    return best
  }

  /** 从文本元素向上找可点击祖先 */
  function toClickable(el) {
    var cur = el
    while (cur && cur !== document.body) {
      var tag = cur.tagName.toLowerCase()
      if (tag === 'button' || tag === 'a' || cur.getAttribute('role') === 'button') return cur
      var cls = cur.className || ''
      if (typeof cls === 'string' && (cls.indexOf('btn') >= 0 || cls.indexOf('button') >= 0 || cls.indexOf('link') >= 0 || cls.indexOf('cover') >= 0)) return cur
      if (window.getComputedStyle(cur).cursor === 'pointer') return cur
      cur = cur.parentElement
    }
    return el
  }

  /** 按关键词找「像卡片」的最内层可见元素（视频卡片定位） */
  function findCard(keyword, minW, minH, maxTextLen) {
    minW = minW || 100; minH = minH || 30; maxTextLen = maxTextLen || 200
    if (!keyword) return null
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null)
    var candidates = []
    var seen = 0
    var node
    while ((node = walker.nextNode()) && seen < 30) {
      var raw = node.nodeValue
      if (!raw || raw.indexOf(keyword) === -1) continue
      var el = node.parentElement
      if (!el || isSelfPanel(el)) continue
      seen++
      for (var depth = 0; el && el !== document.body && depth < 10; depth++) {
        if ((el.textContent || '').length > maxTextLen) break
        var r = el.getBoundingClientRect()
        if (r.width >= minW && r.height >= minH) {
          candidates.push({ el: el, area: r.width * r.height })
          break
        }
        el = el.parentElement
      }
    }
    if (!candidates.length) return null
    candidates.sort(function (a, b) { return a.area - b.area })
    return candidates[0].el
  }

  /** 封面弹窗：以 .cover-editor-head 为锚点取最外层 dialog（含 footer） */
  function findCoverDialog() {
    var heads = document.querySelectorAll('.cover-editor-head')
    for (var i = 0; i < heads.length; i++) {
      var head = heads[i]
      if (isSelfPanel(head)) continue
      var node = head.parentElement
      var dialogRoot = null
      while (node && node !== document.body) {
        if (node.id === PANEL_ID) break
        var cls = (node.className || '').toString().toLowerCase()
        if (cls.indexOf('dialog') >= 0 || cls.indexOf('modal') >= 0) dialogRoot = node
        node = node.parentElement
      }
      if (dialogRoot) {
        var st = window.getComputedStyle(dialogRoot)
        if (st.display !== 'none' && st.visibility !== 'hidden') return dialogRoot
      }
    }
    var known = document.querySelector(
      '.el-dialog__wrapper:not([style*="display: none"]), .el-dialog:not([style*="display: none"]), [class*="coverMaker"]:not([style*="display: none"]), [class*="cover-maker"]:not([style*="display: none"]), [class*="coverDialog"]:not([style*="display: none"]), [class*="cover-dialog"]:not([style*="display: none"]), [class*="cover-modal"]:not([style*="display: none"])'
    )
    if (known && !isSelfPanel(known)) return known
    return null
  }

  /** 封面弹窗是否已关闭（编辑器头不可见即视为关闭） */
  function isCoverDialogClosed() {
    var heads = document.querySelectorAll('.cover-editor-head')
    for (var i = 0; i < heads.length; i++) {
      var r = heads[i].getBoundingClientRect()
      if (r.width > 0 && r.height > 0) return false
    }
    var cur = findCoverDialog()
    if (!cur) return true
    if (!document.body.contains(cur)) return true
    var s = window.getComputedStyle(cur)
    return s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0'
  }

  function isBtnEnabled(btn) {
    if (!btn) return false
    if (btn.disabled) return false
    if (btn.getAttribute('aria-disabled') === 'true') return false
    var cls = (btn.className || '').toString()
    if (/is-disabled|disabled/.test(cls)) return false
    var parent = btn.closest ? btn.closest('[class*="disabled"]') : null
    if (parent && parent.contains(btn)) return false
    return true
  }

  function descEl(el) {
    if (!el) return null
    var cls = (el.className || '').toString().trim().replace(/\s+/g, '.')
    return '<' + el.tagName.toLowerCase() + (cls ? '.' + cls.slice(0, 40) : '') + '>'
  }

  // ===================== 对外 API（全部同步、返回可 JSON 化数据） =====================
  var api = {
    /** 页面基本信息 + 登录态探测 */
    probe() {
      // 登录态只认域名与登录表单，不做正文关键词匹配 ——
      // 创作中心正常页面的文案里也会出现「登录」（如「扫码登录」入口、账号安全提示），
      // 用关键词判断会把已登录误判成未登录，导致永远等不到「就绪」。
      var host = location.host || ''
      var isLoginPage = /passport\.bilibili\.com/.test(host) ||
        !!document.querySelector('input[type="password"], .login-panel, #login-panel')
      return {
        url: location.href,
        host: host,
        hidden: document.hidden,
        visibility: document.visibilityState,
        hasFocus: document.hasFocus(),
        isLoginPage: isLoginPage,
        titleInputs: document.querySelectorAll('input[placeholder*="标题"], textarea[placeholder*="标题"]').length,
      }
    },

    /**
     * 找视频上传 file input，返回登记信息（Node 侧用 DOM.setFileInputFiles）。
     *
     * 严格模式（默认，requirePrimary !== false）：
     *   只认 B站 真正的主上传入口 .bcc-upload-wrapper input[type="file]。
     *   绝不退回 name="buploader" 的隐藏备用 input —— 它一直挂在页面上、
     *   accept 里也有 mp4，很容易被通用选择器命中，但给它塞文件 B站 完全不响应
     *   （2026-12-05 实测：日志显示 "input[type=file][accept*=\"mp4\"]"，上传直接卡死）。
     *   页面刚落地时 wrapper 可能还没渲染，此时应继续等，而不是退而求其次。
     */
    findVideoInput(requirePrimary) {
      var strict = requirePrimary !== false
      var all = document.querySelectorAll('input[type="file"]')
      var spare = null
      for (var i = 0; i < all.length; i++) {
        var inp = all[i]
        if (isSelfPanel(inp)) continue
        var accept = (inp.getAttribute('accept') || '').toLowerCase()
        if (accept.indexOf('image') >= 0) continue
        if (accept && accept.indexOf('video') === -1 && accept.indexOf('mp4') === -1 && accept.indexOf('.flv') === -1) continue
        var name = (inp.getAttribute('name') || '').toLowerCase()
        var wrapped = !!(inp.closest && inp.closest('.bcc-upload-wrapper'))
        if (name === 'buploader') spare = spare || inp
        if (wrapped) {
          window.__biliAgentInput = inp
          return {
            ok: true,
            selector: '.bcc-upload-wrapper input[type="file"]',
            primary: true,
            accept: accept,
            name: name,
            index: i,
          }
        }
      }
      // 仅显式传 false 时才允许备用入口（诊断脚本用），正式流程永远走严格模式
      if (!strict && spare) {
        window.__biliAgentInput = spare
        return { ok: true, selector: 'input[type="file"][name="buploader"]', primary: false, accept: (spare.getAttribute('accept') || '').toLowerCase(), name: 'buploader', index: -1 }
      }
      return { ok: false, reason: strict ? '主上传入口 .bcc-upload-wrapper 尚未渲染' : '未找到视频上传 input' }
    },

    /** 找封面 image file input（可能有多个比例），全部登记到 window.__biliAgentCoverInputs */
    findCoverInputs() {
      var all = document.querySelectorAll('input[type="file"]')
      var found = []
      for (var i = 0; i < all.length; i++) {
        var inp = all[i]
        if (isSelfPanel(inp)) continue
        var accept = (inp.getAttribute('accept') || '').toLowerCase()
        if (accept.indexOf('image') >= 0 || accept.indexOf('jpg') >= 0 || accept.indexOf('png') >= 0) {
          found.push(inp)
        }
      }
      if (!found.length) {
        var dlg = findCoverDialog()
        if (dlg) {
          var inDialog = dlg.querySelectorAll('input[type="file"]')
          for (var k = 0; k < inDialog.length; k++) found.push(inDialog[k])
        }
      }
      window.__biliAgentCoverInputs = found
      return { ok: found.length > 0, count: found.length }
    },

    /** 标题输入框：返回第一个可用的（优先精确 placeholder） */
    findTitleInput() {
      var precise = ['input[placeholder*="输入标题"]', 'textarea[placeholder*="输入标题"]', 'input[placeholder*="填写标题"]', 'textarea[placeholder*="填写标题"]', 'input[placeholder*="作品标题"]', 'textarea[placeholder*="作品标题"]']
      for (var i = 0; i < precise.length; i++) {
        var el = document.querySelector(precise[i])
        if (el && isVisible(el)) { window.__biliAgentTitle = el; return { ok: true, precise: true, value: el.value || '' } }
      }
      var fb = ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]', '[class*="title"] input', '[class*="title"] textarea']
      for (var j = 0; j < fb.length; j++) {
        var el2 = document.querySelector(fb[j])
        if (el2 && isVisible(el2)) { window.__biliAgentTitle = el2; return { ok: true, precise: false, value: el2.value || '' } }
      }
      return { ok: false }
    },

    /** 读当前主标题值（终检用） */
    readTitle() {
      var el = window.__biliAgentTitle
      if (el && document.body.contains(el)) return { ok: true, value: el.value || '' }
      var r = api.findTitleInput()
      return r.ok ? { ok: true, value: r.value } : { ok: false, value: '' }
    },

    /** 用原生 setter 写标题（Vue 兼容），返回写入后的实际值 */
    setTitle(value) {
      var el = window.__biliAgentTitle
      if (!el || !document.body.contains(el)) {
        var r = api.findTitleInput()
        if (!r.ok) return { ok: false, reason: '未找到标题输入框' }
        el = window.__biliAgentTitle
      }
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      var setter = Object.getOwnPropertyDescriptor(proto, 'value')
      if (setter && setter.set) setter.set.call(el, value)
      else el.value = value
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
      return { ok: true, value: el.value || '' }
    },

    // ---------- 创作声明 ----------
    findDeclarationLabel() {
      var labels = ['创作声明', '创作者声明']
      var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null)
      var node, best = null
      while ((node = walker.nextNode())) {
        var t = norm(node.nodeValue)
        if (!t || t.length > 16) continue
        var hit = false
        for (var i = 0; i < labels.length; i++) if (t.indexOf(norm(labels[i])) >= 0) hit = true
        if (!hit) continue
        var el = node.parentElement
        if (!el || isSelfPanel(el) || !isVisible(el)) continue
        if (!best || (el.textContent || '').length < (best.textContent || '').length) best = el
      }
      if (!best) return { ok: false }
      window.__biliAgentDeclLabel = best
      // 沿祖先链找同组的下拉组件。
      // 注意：必须用精确 class，不能用 [class*="select"] —— 页面上大量
      // task-selected / hot-tag-selected 之类元素会先命中，点它们完全无效
      // （2026-12-05 真实投稿踩坑：连点 4 个无关区域全部失败）。
      // 创作声明用的是 .bcc-select 自定义组件，不是原生 select。
      var row = best
      var selectEl = null
      for (var d = 0; d < 8 && row && row !== document.body; d++) {
        selectEl = row.querySelector('.bcc-select, .el-select')
        if (selectEl) break
        row = row.parentElement
      }
      // 兜底：全页找含「无需标注」选项的 bcc-select
      if (!selectEl) {
        var allSel = document.querySelectorAll('.bcc-select, .el-select')
        for (var s = 0; s < allSel.length; s++) {
          if (/无需标注|不添加创作声明/.test(norm(allSel[s].textContent))) { selectEl = allSel[s]; break }
        }
      }
      window.__biliAgentDeclScope = (row && row !== document.body) ? row : best.parentElement
      window.__biliAgentDeclSelect = selectEl
      return { ok: true, scope: descEl(window.__biliAgentDeclScope), select: descEl(selectEl) }
    },

    /** 创作声明当前显示值（bcc-select 用 readonly input 显示，必须查 input.value） */
    readDeclaration() {
      var scope = window.__biliAgentDeclScope
      if (!scope || !document.body.contains(scope)) {
        var r = api.findDeclarationLabel()
        if (!r.ok) return { ok: false, value: '' }
        scope = window.__biliAgentDeclScope
      }
      var targets = ['内容无需标注', '无需标注', '不添加创作声明', '内容无需添加声明']
      var norms = targets.map(norm)
      var hit = function (v) {
        var n = norm(v)
        if (!n) return false
        for (var i = 0; i < norms.length; i++) if (n === norms[i] || n.indexOf(norms[i]) >= 0) return true
        return false
      }
      var inputs = scope.querySelectorAll('input, textarea')
      for (var i = 0; i < inputs.length; i++) {
        if (hit(inputs[i].value || '')) return { ok: true, value: norm(inputs[i].value) }
      }
      var walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null)
      var node
      while ((node = walker.nextNode())) {
        var t = norm(node.nodeValue)
        if (!t || t.length > 16) continue
        if (hit(t) && isVisible(node.parentElement)) return { ok: true, value: t }
      }
      // 没命中目标值时，把当前显示内容原样返回，便于诊断
      var shown = ''
      for (var k = 0; k < inputs.length; k++) if (inputs[k].value) { shown = norm(inputs[k].value); break }
      return { ok: false, value: shown }
    },

    /** 声明下拉的候选触发区域（Node 侧逐个发真实点击） */
    declarationOpeners() {
      var label = window.__biliAgentDeclLabel
      var scope = window.__biliAgentDeclScope
      var selectEl = window.__biliAgentDeclSelect
      var out = []
      function push(el, tag) {
        if (!el || isSelfPanel(el)) return
        if (!isVisible(el)) return
        out.push({ tag: tag, c: centerOf(el) })
      }
      if (selectEl) {
        push(selectEl.querySelector('.bcc-select-input-inner, .el-select__wrapper, .el-input__inner, [class*="select-input"]'), 'input')
        push(selectEl.querySelector('.bcc-select-input-wrap'), 'wrap')
        push(selectEl, 'select')
      }
      push(label, 'label')
      push(scope, 'scope')
      return { ok: out.length > 0, openers: out }
    },

    /** 目标选项此刻是否可见（可见 = 菜单开着 = 还没选中） */
    findDeclarationOption() {
      var targets = ['内容无需标注', '无需标注', '不添加创作声明', '内容无需添加声明']
      var norms = targets.map(norm)
      var maxHitLen = 20
      var label = window.__biliAgentDeclLabel
      var scope = window.__biliAgentDeclScope
      var best = null
      var roots = [scope, document]
      for (var r = 0; r < roots.length; r++) {
        var root = roots[r]
        if (!root) continue
        var els = root.querySelectorAll('.bcc-select-option-list [class*="option"], [class*="option"], li')
        for (var i = 0; i < els.length; i++) {
          var el = els[i]
          var cls = (el.className || '').toString()
          // 排除 tooltip 包裹层与 option-list 容器本身（点容器等于点空白）
          if (/hover-tips|tooltip|option-list|list-wrap/i.test(cls)) continue
          if (isSelfPanel(el)) continue
          if (label && label.contains(el)) continue
          var t = norm(el.textContent)
          if (!t || t.length > maxHitLen) continue
          var exact = norms.indexOf(t) >= 0
          var partial = false
          for (var k = 0; k < norms.length; k++) if (t.indexOf(norms[k]) >= 0) partial = true
          if (!exact && !partial) continue
          var rect = el.getBoundingClientRect()
          // bcc-select 的下拉用 CSS 过渡展开（bcc-select-zoom-in-top-enter-active）。
          // 页面在后台时 rAF 被暂停，过渡动画不推进，li 高度一直是 0 ——
          // 但 DOM 和 Vue 事件都在，派发鼠标序列照样能选中。
          // 所以只要它挂在 option-list 里就算命中，不要求 height>0。
          var inOptionList = !!el.closest('.bcc-select-option-list')
          if (!inOptionList && (rect.width <= 0 || rect.height <= 0 || !isVisible(el))) continue
          var looksOption = /bcc-option|option-item|(^|[-_ ])option([-_ ]|$)/i.test(cls) ? 0 : 1
          var score = (exact ? 0 : 1000) + looksOption * 10 + t.length + el.childElementCount * 0.1
          if (!best || score < best.score) best = { el: el, score: score }
        }
        if (best) break
      }
      if (!best) return { ok: false }
      window.__biliAgentOption = best.el
      return { ok: true, c: centerOf(best.el), text: norm(best.el.textContent), h: Math.round(best.el.getBoundingClientRect().height) }
    },

    /** 直接对选项元素派发完整鼠标事件序列（不依赖坐标，h=0 时也能选中） */
    clickDeclarationOption() {
      var el = window.__biliAgentOption
      if (!el || !document.body.contains(el)) return { ok: false, reason: '选项已脱离 DOM' }
      var r = el.getBoundingClientRect()
      var opts = {
        bubbles: true, cancelable: true, view: window, composed: true,
        clientX: Math.round(r.left + r.width / 2),
        clientY: Math.round(r.top + r.height / 2),
      }
      var pOpts = { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true }
      try { el.dispatchEvent(new PointerEvent('pointerdown', pOpts)) } catch (e) { /* ignore */ }
      el.dispatchEvent(new MouseEvent('mousedown', opts))
      try { el.dispatchEvent(new PointerEvent('pointerup', pOpts)) } catch (e) { /* ignore */ }
      el.dispatchEvent(new MouseEvent('mouseup', opts))
      el.dispatchEvent(new MouseEvent('click', opts))
      return { ok: true, text: norm(el.textContent) }
    },

    /**
     * B站「本地浏览器存在 N 个未提交的视频 / 继续编辑 / 不用了」询问框。
     *
     * 留着作为一道保险：如果 B站 以后真的开始在本 profile 里持久化草稿，
     * 这个框会挡住上传入口。自动化统一选「不用了」，从干净页面开始。
     *
     * 注意（2026-12-05 实测纠正）：**它不是重复视频的来源**。
     * 重新打开投稿页时卡片数是 0，也没有弹框 —— 之前那些「等待上传」的同名卡片，
     * 是伪造 change 事件让 B站 把同一个文件多入队了几份（见 driver.setFileToInput 的注释）。
     */
    findDraftResumeDialog() {
      var text = norm(document.body.innerText || '')
      var hasPrompt = text.indexOf('未提交的视频') >= 0
      if (!hasPrompt) return { ok: false, present: false }
      var el = findExactText('不用了')
      if (!el) {
        // 兜底：按钮文案可能在「不用了」前后带了空格/括号
        var all = document.querySelectorAll('button, .bcc-button, [class*="btn"], [role="button"]')
        for (var i = 0; i < all.length; i++) {
          var t = norm(all[i].textContent)
          if (t && t.length <= 6 && /不用了|放弃|不恢复|新建/.test(t)) { el = all[i]; break }
        }
      }
      if (!el) return { ok: false, present: true, reason: '有草稿提示但未找到「不用了」按钮' }
      var btn = toClickable(el)
      if (btn.scrollIntoView) btn.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      return { ok: true, present: true, text: norm(btn.textContent), c: centerOf(btn) }
    },

    /**
     * B站 风控验证码（整页 / 弹层）。
     *
     * 反面教材（2026-12-05 12:43 自己踩的）：body 上的 risk-captcha-adapt-pc
     * 只是 B站 的**样式钩子类**，正常投稿页也一直带着它。
     * 一开始拿它当判据，结果每次都被误判成「弹验证码」，白等 10 分钟。
     * 所以判据必须是「真的有可见的验证码面板」，或者「整页已经没有上传表单了」。
     */
    findRiskCaptcha() {
      var boxes = document.querySelectorAll('[class*="risk-captcha"]:not(body), [class*="geetest_panel"], [class*="captcha-container"], iframe[src*="captcha"], iframe[src*="verify"]')
      for (var i = 0; i < boxes.length; i++) {
        var r = boxes[i].getBoundingClientRect()
        if (r.width > 100 && r.height > 100) return { ok: true, kind: 'overlay' }
      }
      // 整页接管：既没有上传入口，也没有任何视频卡片，正文才出现验证文案
      var noForm = !document.querySelector('.bcc-upload-wrapper input[type="file"]')
      var noCards = document.querySelectorAll('.task').length === 0
      if (noForm && noCards) {
        var t = norm(document.body.innerText || '')
        if (t.indexOf('请完成验证') >= 0 || t.indexOf('拖动滑块') >= 0 || t.indexOf('请先完成验证') >= 0) {
          return { ok: true, kind: 'page' }
        }
      }
      return { ok: false }
    },

    /**
     * 当前页面的视频卡片数量。
     * 一个视频一个稿件 → 正常恒为 1 张（真 file chooser 上传时实测稳定为 1）。
     * >1 只有一种可能：本次上传被重复入队了（伪造 change 事件那条老路），
     * 继续投稿就会产出 N 个一模一样的视频 —— 必须中止。
     */
    countTaskCards() {
      var cards = document.querySelectorAll('.task')
      var texts = []
      for (var i = 0; i < cards.length && i < 10; i++) {
        var name = (cards[i].getAttribute && cards[i].getAttribute('title')) || ''
        var t = norm(cards[i].textContent)
        texts.push((name || t).slice(0, 40))
      }
      return { count: cards.length, texts: texts }
    },

    // ---------- 可见范围 ----------
    /**
     * 「更多设置」折叠区的展开按钮。
     * B站 新版投稿页把可见范围 / 定时发布 / 水印 全部收进 div.setting，
     * 默认 display:none。不展开的话 querySelector 能拿到节点，但 rect 全是 0x0，
     * 真实鼠标点击必然报「点击目标不可见」（2026-12-05 实测踩坑）。
     * 展开按钮是 .setting 前一个 .title 里的 .label（文案「更多设置（含声明与权益…）」）。
     */
    findMoreSettingsToggle() {
      var setting = document.querySelector('.setting')
      if (setting) {
        var st = window.getComputedStyle(setting)
        if (st.display !== 'none' && st.visibility !== 'hidden') {
          return { ok: true, expanded: true }
        }
      }
      var label = null
      if (setting && setting.previousElementSibling) {
        label = setting.previousElementSibling.querySelector('.label')
      }
      if (!label) {
        // 结构改版兜底：按文案找（「更多设置」后面还会跟一段说明，不能用精确匹配）
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null)
        var node
        while ((node = walker.nextNode())) {
          var t = norm(node.nodeValue)
          if (!t || t.indexOf('更多设置') === -1) continue
          var el = node.parentElement
          if (!el || isSelfPanel(el)) continue
          label = el
          break
        }
      }
      if (!label) return { ok: false, expanded: false, reason: '未找到「更多设置」展开按钮' }
      // 真实点击用视口坐标，必须先滚进视口
      if (label.scrollIntoView) label.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      return { ok: true, expanded: false, text: norm(label.textContent).slice(0, 12), c: centerOf(label) }
    },

    /**
     * 直接对「更多设置」标签派发完整鼠标事件序列（不依赖坐标）。
     * 为什么不用真实鼠标点击：见 clickVisibility 的说明。
     */
    clickMoreSettingsToggle() {
      var setting = document.querySelector('.setting')
      if (setting) {
        var st = window.getComputedStyle(setting)
        if (st.display !== 'none' && st.visibility !== 'hidden') return { ok: true, expanded: true }
      }
      var label = null
      if (setting && setting.previousElementSibling) {
        label = setting.previousElementSibling.querySelector('.label')
      }
      if (!label) {
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null)
        var node
        while ((node = walker.nextNode())) {
          var t = norm(node.nodeValue)
          if (!t || t.indexOf('更多设置') === -1) continue
          var el = node.parentElement
          if (!el || isSelfPanel(el)) continue
          label = el
          break
        }
      }
      if (!label) return { ok: false, reason: '未找到「更多设置」展开按钮' }
      var r = label.getBoundingClientRect()
      var opts = {
        bubbles: true, cancelable: true, view: window, composed: true,
        clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2),
      }
      var pOpts = { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true }
      try { label.dispatchEvent(new PointerEvent('pointerdown', pOpts)) } catch (e) { /* ignore */ }
      label.dispatchEvent(new MouseEvent('mousedown', opts))
      try { label.dispatchEvent(new PointerEvent('pointerup', pOpts)) } catch (e) { /* ignore */ }
      label.dispatchEvent(new MouseEvent('mouseup', opts))
      label.dispatchEvent(new MouseEvent('click', opts))
      return { ok: true, expanded: false }
    },

    /**
     * 直接对可见范围 radio 派发完整鼠标事件序列（不依赖坐标）。
     *
     * 为什么不用真实鼠标：可见范围在页面底部，「更多设置」展开后页面高度/滚动位置会变，
     * 探针取到的坐标和真正落点经常差几十像素，真实点击会点空 ——
     * 2026-12-05 实测：同一份代码时而生效、时而完全不响应，靠 sleep 猜滚动延迟治不了。
     * DOM 事件直接派发到组件根节点，Vue 的监听器照样收到，与创作声明下拉同一套解法。
     */
    clickVisibility(text) {
      var target = norm(text || '仅自己可见')
      var spans = document.querySelectorAll('.check-radio-v2-name')
      var container = null
      for (var i = 0; i < spans.length; i++) {
        if (norm(spans[i].textContent) !== target) continue
        container = spans[i].closest('.check-radio-v2-container')
        if (container) break
      }
      if (!container) {
        var all = document.querySelectorAll('div, span, label')
        for (var j = 0; j < all.length; j++) {
          if (norm(directTextOf(all[j])) !== target) continue
          container = all[j].closest('.check-radio-v2-container') || all[j].parentElement
          if (container) break
        }
      }
      if (!container) return { ok: false, reason: '未找到可见范围「' + target + '」' }
      var rr = container.getBoundingClientRect()
      if (rr.width <= 0 || rr.height <= 0) return { ok: false, hidden: true, reason: '可见范围在折叠区（先展开「更多设置」）' }
      var opts = {
        bubbles: true, cancelable: true, view: window, composed: true,
        clientX: Math.round(rr.left + rr.width / 2), clientY: Math.round(rr.top + rr.height / 2),
      }
      var pOpts = { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true }
      try { container.dispatchEvent(new PointerEvent('pointerdown', pOpts)) } catch (e) { /* ignore */ }
      container.dispatchEvent(new MouseEvent('mousedown', opts))
      try { container.dispatchEvent(new PointerEvent('pointerup', pOpts)) } catch (e) { /* ignore */ }
      container.dispatchEvent(new MouseEvent('mouseup', opts))
      container.dispatchEvent(new MouseEvent('click', opts))
      return { ok: true }
    },

    findVisibility(text) {
      var target = norm(text || '仅自己可见')
      var spans = document.querySelectorAll('.check-radio-v2-name')
      for (var i = 0; i < spans.length; i++) {
        if (norm(spans[i].textContent) !== target) continue
        var container = spans[i].closest('.check-radio-v2-container')
        if (!container) continue
        var box = container.querySelector('.check-radio-v2-box')
        // 注意：选中态类名是 check-radio-v2-box-checked，不是独立的 checked 类。
        // 旧写法 classList.contains('checked') 永远 false —— 点击明明生效也会被判「未选中」
        // （2026-12-05 实测：box 已带 -checked，流程却报点击后未生效）。
        var boxCls = box ? (box.className || '').toString() : ''
        var active = container.classList.contains('active') ||
          container.classList.contains('checked') ||
          /(^|[\s-])checked(\s|$)|box-checked/.test(boxCls)
        // 命中 ≠ 可点：整块藏在「更多设置」里时 rect 是 0x0。
        // 这里明确区分「没找到」和「找到了但没展开」，避免 Node 侧报含糊的「点击目标不可见」。
        var rect = container.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) {
          return { ok: false, hidden: true, reason: '可见范围区域在折叠区（未展开「更多设置」）' }
        }
        if (container.scrollIntoView) container.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        return { ok: true, active: !!active, c: centerOf(container) }
      }
      // 兜底：直接文本节点匹配
      var all = document.querySelectorAll('div, span, label')
      for (var j = 0; j < all.length; j++) {
        if (norm(directTextOf(all[j])) !== target) continue
        var clickable = all[j].closest('.check-radio-v2-container') || all[j].parentElement
        if (!clickable) continue
        var cls = (clickable.className || '').toString() + ' ' + ((clickable.querySelector('.check-radio-v2-box') || {}).className || '')
        var act = /active|checked/.test(cls)
        var r2 = clickable.getBoundingClientRect()
        if (r2.width <= 0 || r2.height <= 0) {
          return { ok: false, hidden: true, reason: '可见范围区域在折叠区（未展开「更多设置」）' }
        }
        if (clickable.scrollIntoView) clickable.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        return { ok: true, active: act, c: centerOf(clickable), fallback: true }
      }
      return { ok: false }
    },

    // ---------- 封面 ----------
    findCoverEntry() {
      var labels = ['添加封面', '添加主封面', '封面设置', '更换封面', '选择封面', '上传封面']
      var found = null
      var foundLabel = ''
      for (var i = 0; i < labels.length; i++) {
        var el = findExactText(labels[i])
        if (el) {
          var btn = toClickable(el)
          if (btn && isVisible(btn)) { found = btn; foundLabel = labels[i]; break }
        }
      }
      // 结构兜底：找「封面」标签所在表单项里的可点击元素
      if (!found) {
        var fallback = ['封面', '* 封面', '添加主封面', '添加封面']
        var all = document.querySelectorAll('div, span, label')
        for (var j = 0; j < all.length; j++) {
          var dt = directTextOf(all[j])
          if (fallback.indexOf(dt) === -1) continue
          var parent = all[j].closest('.el-form-item') || all[j].parentElement
          if (!parent) continue
          var cand = parent.querySelector('[style*="cursor: pointer"], [class*="cover"], [class*="btn"]')
          if (cand && isVisible(cand)) { found = cand; foundLabel = '结构兜底'; break }
        }
      }
      if (!found) return { ok: false }
      // 必须先滚进视口：前面的可见范围步骤会把页面滚到底部，
      // 封面在视口外时 rect.top 是负数，真实鼠标点击会落到浏览器工具栏上（点空）。
      if (found.scrollIntoView) found.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      var rr = found.getBoundingClientRect()
      return {
        ok: true,
        label: foundLabel,
        inViewport: rr.top >= 0 && rr.left >= 0 && rr.bottom <= window.innerHeight && rr.right <= window.innerWidth,
        c: centerOf(found),
      }
    },

    coverDialogState() {
      var dlg = findCoverDialog()
      return { open: !!dlg, closed: isCoverDialogClosed() }
    },

    /** 封面上传是否完成（无「上传中」提示 + 出现本地 blob/data 预览图） */
    coverUploaded() {
      var root = findCoverDialog() || document
      var all = root.querySelectorAll('*')
      for (var i = 0; i < all.length; i++) {
        var t = all[i].textContent || ''
        if (t.length < 30 && (t.indexOf('上传中') >= 0 || /上传\s*\d+%/.test(t))) return { done: false, reason: '上传中' }
      }
      var imgs = root.querySelectorAll('img')
      for (var j = 0; j < imgs.length; j++) {
        var src = imgs[j].getAttribute('src') || ''
        if (/^(blob:|data:)/.test(src) && imgs[j].complete && imgs[j].naturalWidth > 50 && imgs[j].naturalHeight > 50) {
          return { done: true, how: 'blob' }
        }
      }
      if (findCoverDialog()) {
        for (var k = 0; k < imgs.length; k++) {
          var src2 = imgs[k].getAttribute('src') || ''
          if (/^https?:/.test(src2) && imgs[k].complete && imgs[k].naturalWidth > 50 && imgs[k].naturalHeight > 50) {
            return { done: true, how: 'http' }
          }
        }
      }
      return { done: false, reason: '无预览图' }
    },

    /** 封面确认按钮（「完成」） */
    findCoverConfirm() {
      var dlg = findCoverDialog()
      var root = dlg || document
      var labels = ['完成', '确定', '应用', '保存', '保存封面', '确认封面', '完成编辑', '使用此封面']
      for (var i = 0; i < labels.length; i++) {
        var el = findExactText(labels[i], root)
        if (el) {
          var b = toClickable(el)
          if (b) return { ok: true, label: labels[i], enabled: isBtnEnabled(b), c: centerOf(b) }
        }
      }
      var footer = root.querySelector('.bcc-dialog__footer, .bcc-dialog [class*="footer"]')
      if (footer) {
        var btns = Array.prototype.slice.call(footer.querySelectorAll('button, [role="button"], [class*="button"], [class*="btn"]'))
          .filter(function (x) { return (x.textContent || '').trim().length > 0 })
        var primary = null
        for (var j = 0; j < btns.length; j++) {
          if (/primary|submit|confirm|main/i.test((btns[j].className || '').toString())) { primary = btns[j]; break }
        }
        var pick = primary || btns[btns.length - 1]
        if (pick) return { ok: true, label: 'footer兜底', enabled: isBtnEnabled(pick), c: centerOf(pick) }
      }
      // 诊断：把按钮区结构返回，便于改版时定位
      var texts = []
      var allBtn = root.querySelectorAll('button, [class*="btn"], [class*="button"], [role="button"]')
      for (var m = 0; m < allBtn.length && texts.length < 20; m++) {
        var txt = norm(allBtn[m].textContent)
        if (txt) texts.push(txt)
      }
      return { ok: false, buttons: texts, footer: footer ? footer.outerHTML.replace(/\s+/g, ' ').slice(0, 400) : null }
    },

    /** 封面弹窗关闭按钮（跳过封面时用） */
    findCoverClose() {
      var sel = '.cover-editor-head-close, .bcc-dialog__header [class*="close"], [class*="dialog"] [class*="close"], [class*="close-btn"]'
      var el = document.querySelector(sel)
      if (el && isVisible(el)) return { ok: true, c: centerOf(el) }
      return { ok: false }
    },

    // ---------- 投稿 ----------
    findSubmitButton() {
      // 页面上可能同时存在多个「立即投稿」文本节点（桌面底栏 + 隐藏的移动端布局 / 弹层残留），
      // findExactText 只返回一个，很容易命中隐藏的那个 → rect 0x0 → 点击报「目标不可见」
      // （2026-12-05 12:17 真实投稿：第 1 个视频就死在这）。
      // 这里收集所有候选，优先返回可见且未禁用的。
      var cands = []
      var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null)
      var node
      while ((node = walker.nextNode())) {
        if (norm(node.nodeValue) !== '立即投稿') continue
        var el = node.parentElement
        if (!el || isSelfPanel(el)) continue
        var btn = toClickable(el)
        if (!btn) continue
        var r = btn.getBoundingClientRect()
        cands.push({ el: btn, w: r.width, h: r.height, enabled: isBtnEnabled(btn) })
      }
      if (!cands.length) return { ok: false }
      var pick = null
      for (var i = 0; i < cands.length; i++) {
        if (cands[i].w > 0 && cands[i].h > 0 && cands[i].enabled) { pick = cands[i]; break }
      }
      if (!pick) for (var j = 0; j < cands.length; j++) if (cands[j].w > 0 && cands[j].h > 0) { pick = cands[j]; break }
      if (!pick) pick = cands[0]
      if (pick.w > 0 && pick.el.scrollIntoView) {
        pick.el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      }
      return { ok: true, enabled: pick.enabled, candidates: cands.length, c: centerOf(pick.el) }
    },

    /** 「投稿中」进度文案是否出现（提交生效信号之一） */
    submitProgressShown() {
      var txt = document.body.innerText || ''
      return /投稿中|正在提交/.test(txt)
    },

    findMessageBox() {
      var el = document.querySelector('.el-message-box')
      return { ok: !!el && isVisible(el), text: el ? norm(el.textContent).slice(0, 120) : '' }
    },

    // ---------- 视频卡片 ----------
    /**
     * 第 index 张视频卡片的位置与名字。
     * 卡片本身没有 id，只能按下标取；名字优先用 title 属性（= 文件名）。
     */
    findTaskCard(index) {
      var cards = document.querySelectorAll('.task')
      var i = typeof index === 'number' ? index : 0
      if (i < 0 || i >= cards.length) return { ok: false, total: cards.length }
      var c = cards[i]
      var item = c.closest('.task-list-content-item') || c.parentElement || c
      if (item.scrollIntoView) item.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      var r = (c.getBoundingClientRect().width > 0 ? c : item).getBoundingClientRect()
      return { ok: true, total: cards.length, name: (c.getAttribute && c.getAttribute('title')) || norm(c.textContent).slice(0, 40), c: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), visible: r.width > 0 && r.height > 0 } }
    },

    /**
     * 第 index 张卡片的删除按钮（.task-delete）。
     * 重要：B站 只给**当前选中的那张卡片**渲染删除按钮 ——
     * 全页面只有一个 .task-delete，而且**不跟随鼠标悬停**（2026-12-05 实测）。
     * 所以调用方必须先点一下卡片把它选中，等 500~600ms 再调本方法。
     */
    findTaskDelete(index) {
      var cards = document.querySelectorAll('.task')
      var i = typeof index === 'number' ? index : 0
      if (i < 0 || i >= cards.length) return { ok: false }
      var card = cards[i]
      var item = card.closest('.task-list-content-item') || card.parentElement
      var del = item ? item.querySelector('.task-delete') : null
      // 兜底：全局那一个删除按钮，确认它属于这张卡片才认
      if (!del) {
        var all = document.querySelectorAll('.task-delete')
        for (var k = 0; k < all.length; k++) {
          var owner = all[k].closest('.task-list-content-item')
          if (owner && owner.querySelector('.task') === card) { del = all[k]; break }
        }
      }
      if (!del) return { ok: false, reason: '这张卡片还没被选中，删除按钮没渲染' }
      var r = del.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return { ok: false, reason: '删除按钮不可见' }
      return { ok: true, c: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), visible: true } }
    },

    /** 删除视频卡片的二次确认框「确定」（.delete-confirm-container） */
    findDeleteConfirm() {
      var box = document.querySelector('.delete-confirm-container')
      if (!box) return { ok: false }
      var br = box.getBoundingClientRect()
      if (br.width <= 0 || br.height <= 0) return { ok: false }
      var all = box.querySelectorAll('button, [class*="btn"], [role="button"], div, span')
      for (var i = 0; i < all.length; i++) {
        if (norm(all[i].textContent) !== '确定') continue
        var b = toClickable(all[i])
        if (!b || !isVisible(b)) continue
        return { ok: true, c: centerOf(b) }
      }
      return { ok: false, reason: '确认框里没找到「确定」' }
    },

    findCard(keyword) {
      var el = findCard(keyword, 100, 30, 200)
      if (!el) return { ok: false }
      var clickable = toClickable(el)
      return { ok: true, c: centerOf(clickable), tag: clickable.tagName }
    },

    /** 滚动到指定坐标附近（确保目标在视口内，真实鼠标点击才命中） */
    scrollIntoView(selector) {
      var el = document.querySelector(selector)
      if (el) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      return { ok: !!el }
    },

    /** 页面是否有「未上传/必填未填」类错误提示（终检用） */
    readFormErrors() {
      var out = []
      var all = document.querySelectorAll('[class*="error"], [class*="tip"], [class*="warn"]')
      for (var i = 0; i < all.length; i++) {
        var el = all[i]
        if (isSelfPanel(el) || !isVisible(el)) continue
        var t = norm(el.textContent)
        if (t && t.length < 40 && /必填|请上传|请填写|不能为空|请选择/.test(t)) out.push(t)
        if (out.length >= 10) break
      }
      return { ok: out.length > 0, errors: out }
    },

    /** 错误现场快照（比 outerHTML 更直观，配合 Node 侧截图） */
    snapshot() {
      var grab = function (sel, len) {
        var el = document.querySelector(sel)
        return el ? el.outerHTML.replace(/\s+/g, ' ').slice(0, len || 500) : null
      }
      var dlg = findCoverDialog()
      return {
        url: location.href,
        title: grab('input[placeholder*="标题"], textarea[placeholder*="标题"]', 300),
        visibility: grab('.check-radio-v2-container', 400),
        declaration: grab('.el-select, .bcc-select, [class*="select"]', 500),
        coverDialog: dlg ? dlg.outerHTML.replace(/\s+/g, ' ').slice(0, 900) : null,
        submit: grab('button', 200),
        bodyText: norm(document.body.innerText).slice(0, 1200),
      }
    },
  }

  window.__biliAgent = api
  return true
})()
`

/** 页面侧「等待」全部由 Node 轮询完成，这里只保留被复用的纯工具 */
export const AGENT_GLOBAL = '__biliAgent'
