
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

  /** 封面弹窗：以 .cover-editor-head 为锚点取最外层 dialog（含 footer） */
  function findCoverDialog() {
    // 优先「可见的最后一个」：第 2 个视频投稿时，第 1 个视频的弹窗可能还留在 DOM 里
    var vis = currentCoverRoot()
    if (vis) return vis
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

  // ===================== 封面弹窗定位（2026-12-05 第 2 个视频踩坑后重写） =====================
  //
  // 背景：同一个页面连续投第 2 个视频时，第 1 个视频用过的封面弹窗**可能仍留在 DOM 里**
  // （隐藏或尺寸为 0）。旧的探针全是 document.querySelector(...) 取**第一个**匹配，
  // 于是全部读到第 1 个视频那个残留弹窗 —— 画布找不到 / 点到 0x0 / 上传进错画布。
  // 这里的规则统一改成：
  //   1) 只在**当前可见**的弹窗里找；
  //   2) 多个候选时取**最后一个**（B站 新弹窗是后挂的）；
  //   3) 类名找不到就退到**文案**（首页推荐封面（4:3）/ 个人空间封面（16:9）），再退到**顺序**；
  //   4) 任何异常都不许抛（抛出去会被 Node 侧 waitFor 吞掉，只剩一句笼统的超时）。

  /** 当前可见的封面弹窗根节点；多个时取最后一个（最新挂载的） */
  function visibleCoverRoot() {
    var heads = document.querySelectorAll('.cover-editor-head')
    var best = null
    for (var i = 0; i < heads.length; i++) {
      var head = heads[i]
      if (isSelfPanel(head)) continue
      var node = head.parentElement
      var root = null
      while (node && node !== document.body) {
        if (node.id === PANEL_ID) break
        var cls = (node.className || '').toString().toLowerCase()
        if (cls.indexOf('dialog') >= 0 || cls.indexOf('modal') >= 0) root = node
        node = node.parentElement
      }
      var cand = root || head.parentElement
      if (!cand) continue
      var st = window.getComputedStyle(cand)
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue
      var r = cand.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      best = cand
    }
    return best
  }

  /**
   * 打开封面弹窗**之前**调用：把页面上已有的弹窗头记下来。
   *
   * 2026-12-05 第 2 个视频事故：第 1 个视频的封面弹窗并没有被隐藏，只是叠在下面
   * （display/visibility 都正常、rect 也非 0），光靠「可见性」根本分不出新旧 ——
   * 于是画布、「上传封面」入口、「完成」按钮全都取到了第 1 个视频那个弹窗，
   * 点击落空 → 激活失败 → 重试耗时间 → 最后点「完成」时坐标错乱，浏览器直接退出。
   * 所以身份判定改成：**快照之外的那个 head 才是本次新打开的弹窗**。
   */
  function snapshotCoverHeads() {
    var heads = document.querySelectorAll('.cover-editor-head')
    var list = []
    for (var i = 0; i < heads.length; i++) list.push(heads[i])
    window.__biliAgentCoverHeads = list
    return { ok: true, count: list.length }
  }

  /** 本次新打开的封面弹窗根节点（快照之外的那个 head）；拿不到就退回「可见的最后一个」 */
  function currentCoverRoot() {
    var snap = window.__biliAgentCoverHeads || []
    var heads = document.querySelectorAll('.cover-editor-head')
    var fresh = null
    for (var i = heads.length - 1; i >= 0; i--) {
      var h = heads[i]
      if (isSelfPanel(h)) continue
      var seen = false
      for (var j = 0; j < snap.length; j++) {
        if (snap[j] === h) { seen = true; break }
      }
      if (!seen) { fresh = h; break }
    }
    if (!fresh) return visibleCoverRoot()
    var node = fresh.parentElement
    var root = null
    while (node && node !== document.body) {
      if (node.id === PANEL_ID) break
      var cls = (node.className || '').toString().toLowerCase()
      if (cls.indexOf('dialog') >= 0 || cls.indexOf('modal') >= 0) root = node
      node = node.parentElement
    }
    return root || fresh.parentElement
  }

  /** 在候选里挑「可见的最后一个」；一个可见的都没有就返回 null */
  function pickLastVisible(list) {
    var best = null
    for (var i = 0; i < list.length; i++) {
      var el = list[i]
      if (!el || isSelfPanel(el)) continue
      var r = el.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) best = el
    }
    return best
  }

  /**
   * 找指定比例的封面画布。
   * @returns {{box:Element, panel:Element|null, how:string}|null}
   */
  function findCoverPanel(ratio) {
    var is169 = ratio === '169'
    var suffix = is169 ? '.editor_16_9' : '.editor_4_3'
    var emptySel = is169 ? '.cover-editor-panel-canvas-empty.ratio_16_9' : '.cover-editor-panel-canvas-empty.ratio_4_3'
    var want = is169 ? '16:9' : '4:3'
    var roots = []
    var dlg = currentCoverRoot()
    if (dlg) roots.push(dlg)
    roots.push(document)

    // 0) 当前 B站 精确结构优先（2026-12-29 线上只读核实）：
    //    有图 = .cover-editor-panel-canvas-image.editor_4_3 / .editor_16_9（内嵌 fabric canvas）
    //    无图 = .cover-editor-panel-canvas-empty.ratio_4_3 / .ratio_16_9（空占位盒，传图后整块替换为有图节点）
    //    外层包裹 div.active / div.inactive 记录当前哪块是激活态。
    for (var r0 = 0; r0 < roots.length; r0++) {
      var exact = []
      var nodes = roots[r0].querySelectorAll('.cover-editor-panel-canvas-image' + suffix + ', ' + emptySel)
      for (var n0 = 0; n0 < nodes.length; n0++) {
        if (!isSelfPanel(nodes[n0]) && isVisible(nodes[n0])) exact.push(nodes[n0])
      }
      if (exact.length) {
        var box = pickLastVisible(exact)
        var emptyBox = (box.className || '').toString().indexOf('empty') >= 0
        return { box: box, panel: stateWrapOf(box), how: emptyBox ? 'empty-exact' : 'class' }
      }
    }

    // 1) 类名（最准）
    for (var r = 0; r < roots.length; r++) {
      var byClass = pickLastVisible(roots[r].querySelectorAll('.cover-editor-panel-canvas-image' + suffix))
      if (byClass) return { box: byClass, panel: panelOf(byClass), how: 'class' }
    }

    // 2) 标题文案：首页推荐封面（4:3）/ 个人空间封面（16:9）
    //    注意：标题自己的 class 里也带 canvas 字样，必须排除掉，否则会把标题当画布
    for (var r2 = 0; r2 < roots.length; r2++) {
      var titles = roots[r2].querySelectorAll('div, span, label, p')
      for (var i = titles.length - 1; i >= 0; i--) {
        var t = titles[i]
        var txt = norm(t.textContent)
        if (!txt || txt.length > 24) continue
        if (txt.indexOf(want) < 0) continue
        if (txt.indexOf('封面') < 0 && txt.indexOf('推荐') < 0 && txt.indexOf('空间') < 0) continue
        if (isSelfPanel(t)) continue
        // 从标题向上找「装得下画布」的容器
        var node = t
        for (var up = 0; up < 6 && node && node !== document.body; up++) {
          var cands = node.querySelectorAll('.cover-editor-panel-canvas-image, [class*="canvas-image"], [class*="canvas"]')
          var best = null
          for (var c = 0; c < cands.length; c++) {
            var el = cands[c]
            if (isSelfPanel(el)) continue
            if ((el.className || '').toString().indexOf('title') >= 0) continue
            var rr = el.getBoundingClientRect()
            if (rr.width > 0 && rr.height > 0) best = el
          }
          if (best) return { box: best, panel: panelOf(best), how: 'text' }
          node = node.parentElement
        }
      }
    }

    // 3) 顺序兜底：弹窗里第 1 / 第 2 块可见画布
    for (var r3 = 0; r3 < roots.length; r3++) {
      var all = roots[r3].querySelectorAll('.cover-editor-panel-canvas-image, [class*="canvas-image"], [class*="canvas"]')
      var visible = []
      for (var k = 0; k < all.length; k++) {
        if (isSelfPanel(all[k])) continue
        if ((all[k].className || '').toString().indexOf('title') >= 0) continue
        var rect = all[k].getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) visible.push(all[k])
      }
      var idx = is169 ? 1 : 0
      if (visible.length > idx) return { box: visible[idx], panel: panelOf(visible[idx]), how: 'order' }
    }

    return null
  }

  /** 向上找 class 带精确 token active / inactive 的状态容器（含自身） */
  function stateWrapOf(box) {
    var node = box
    for (var i = 0; i < 7 && node && node !== document.body; i++) {
      var tokens = ((node.className || '') + '').split(/\s+/)
      for (var j = 0; j < tokens.length; j++) {
        if (tokens[j] === 'active' || tokens[j] === 'inactive') return node
      }
      node = node.parentElement
    }
    return panelOf(box)
  }

  /** 从画布向上找带 active / inactive 的面板容器（fillCoverSlot 靠它判断当前激活的是哪块） */
  function panelOf(box) {
    var node = box && box.parentElement
    for (var i = 0; i < 6 && node && node !== document.body; i++) {
      var tokens = ((node.className || '') + '').split(/\s+/)
      for (var j = 0; j < tokens.length; j++) {
        if (tokens[j] === 'active' || tokens[j] === 'inactive') return node
      }
      node = node.parentElement
    }
    return box ? box.parentElement : null
  }

  /**
   * 指定比例画布的状态（独立函数，api.coverRatioPanel 与 activateCoverPanel 共用）。
   * 绝不抛异常：抛出去会被 Node 侧轮询吞掉，只剩一句没有信息量的超时。
   */
  function coverPanelState(ratio) {
    try {
      var hit = findCoverPanel(ratio)
      if (!hit || !hit.box) {
        return {
          ok: false,
          reason: '没找到 ' + (ratio === '169' ? '16:9' : '4:3') + ' 画布',
          diag: coverDiag(),
        }
      }
      var panel = stateWrapOf(hit.box) || hit.panel || panelOf(hit.box)
      if (panel && panel.scrollIntoView) panel.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      var cls = panel ? (panel.className || '').toString() : ''
      // 'inactive'.indexOf('active') 也会命中 —— 必须按 class token 判断
      var tokens = cls.split(/\s+/)
      var active = false
      for (var i = 0; i < tokens.length; i++) if (tokens[i] === 'active') active = true

      var title = panel && panel.querySelector ? panel.querySelector('.cover-editor-panel-canvas-title') : null
      if (!title && hit.box) {
        var n = hit.box.parentElement
        for (var upT = 0; upT < 4 && n && !title; upT++) {
          if (n.querySelector) title = n.querySelector('.cover-editor-panel-canvas-title')
          n = n.parentElement
        }
      }
      return {
        ok: true,
        how: hit.how,
        active: active,
        canvas: centerOf(hit.box),
        title: title ? centerOf(title) : null,
      }
    } catch (err) {
      return {
        ok: false,
        reason: 'coverPanelState 异常: ' + String(err && err.message ? err.message : err),
        diag: coverDiag(),
      }
    }
  }

  /**
   * 这个 image input 是不是「封面相关」的。
   *
   * 弹窗左侧还有「贴纸 / 文字 / 模版 / 滤镜」工具栏，它们也带 image input ——
   * 把封面图写进去会变成加贴纸。规则：从 input 向上走，
   * 先遇到封面相关（class 带 cover / 4_3 / 16_9，或短文案含 4:3 / 16:9）→ 是；
   * 先遇到工具栏（class 带 tool / sidebar / menu / tab，或短文案含 贴纸 / 滤镜 / 模版）→ 不是。
   */
  function isCoverInput(inp) {
    var node = inp
    for (var up = 0; up < 10 && node && node !== document.body; up++) {
      var cls = (node.className || '').toString().toLowerCase()
      if (cls.indexOf('cover') >= 0) return true
      if (/4_3|16_9/.test(cls)) return true
      var txt = norm(node.textContent)
      if (txt.length < 60 && (txt.indexOf('4:3') >= 0 || txt.indexOf('16:9') >= 0)) return true
      if (cls.indexOf('tool') >= 0 || cls.indexOf('sidebar') >= 0 || cls.indexOf('menu') >= 0 || cls.indexOf('tab') >= 0) return false
      if (txt.length < 40 && (txt.indexOf('贴纸') >= 0 || txt.indexOf('滤镜') >= 0 || txt.indexOf('模版') >= 0)) return false
      node = node.parentElement
    }
    return false
  }

  /**
   * 收集封面弹窗里的 image file input（每个比例一个），顺序即下标。
   * findCoverInputs 与 coverInputsByRatio 共用，保证两边下标一致。
   */
  function collectCoverInputs() {
    var found = []
    var dlg = currentCoverRoot()
    var scopes = []
    if (dlg) scopes.push(dlg)
    scopes.push(document)
    for (var s = 0; s < scopes.length && !found.length; s++) {
      var all = scopes[s].querySelectorAll('input[type="file"]')
      for (var i = 0; i < all.length; i++) {
        var inp = all[i]
        if (isSelfPanel(inp)) continue
        var a = (inp.getAttribute('accept') || '').toLowerCase()
        if (a.indexOf('image') < 0 && a.indexOf('jpg') < 0 && a.indexOf('png') < 0) continue
        if (!isCoverInput(inp)) continue
        found.push(inp)
      }
    }
    // 兜底：一个都没找到时退回旧行为（全文档 image input），交给上层按比例写
    if (!found.length) {
      var any = document.querySelectorAll('input[type="file"]')
      for (var k = 0; k < any.length; k++) {
        if (isSelfPanel(any[k])) continue
        var ac = (any[k].getAttribute('accept') || '').toLowerCase()
        if (ac.indexOf('image') >= 0 || ac.indexOf('jpg') >= 0 || ac.indexOf('png') >= 0) found.push(any[k])
      }
    }
    return found
  }

  function coverDiag() {
    var out = { dialogHeads: 0, visibleDialog: false, canvasImage: 0, canvasClasses: [], panels: 0, titles: [] }
    try {
      out.dialogHeads = document.querySelectorAll('.cover-editor-head').length
      out.visibleDialog = !!visibleCoverRoot()
      out.currentDialog = !!currentCoverRoot()
      var all = document.querySelectorAll('.cover-editor-panel-canvas-image')
      out.canvasImage = all.length
      for (var i = 0; i < all.length && i < 6; i++) {
        out.canvasClasses.push((all[i].className || '').toString().slice(0, 80))
      }
      out.panels = document.querySelectorAll('.cover-editor-panel').length
      var scope = currentCoverRoot() || document
      var cand = scope.querySelectorAll('div, span, label, p')
      for (var j = 0; j < cand.length && out.titles.length < 8; j++) {
        var txt = norm(cand[j].textContent)
        if (!txt || txt.length > 24) continue
        if (txt.indexOf('4:3') >= 0 || txt.indexOf('16:9') >= 0 || txt.indexOf('封面') >= 0) {
          out.titles.push(txt.slice(0, 24))
        }
      }
    } catch (e) {
      out.error = String(e && e.message ? e.message : e)
    }
    return out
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
    /** 封面弹窗里的 image input（真正的那个在 .cover-upload 里，全弹窗只有这一个） */
    findCoverInputs() {
      var found = collectCoverInputs()
      window.__biliAgentCoverInputs = found
      return { ok: found.length > 0, count: found.length }
    },

    /**
     * 封面弹窗里**每个比例各自的 image input**（对齐插件 steps/cover.js 的做法）。
     *
     * 2026-12-05 定位到的关键事实：B站 的封面编辑器给 4:3 / 16:9 **各准备了一个隐藏的
     * image input**，直接往里面写文件就能填对应比例 —— 根本不需要「点画布切激活态 +
     * 点上传入口等文件选择框」。旧路线在第 2 个视频上整套失效（画布切不成激活态、
     * 文件选择框弹不出来），每个比例还要重试 2 次，所以又慢又只填得上一张。
     *
     * 返回每个 input 的下标（与 window.__biliAgentCoverInputs 的顺序一致）和它属于哪个比例；
     * 比例优先按祖先容器的类名（editor_4_3 / editor_16_9）判断，其次按祖先文案（4:3 / 16:9）。
     */
    coverInputsByRatio() {
      try {
        var found = collectCoverInputs()
        window.__biliAgentCoverInputs = found
        var out = []
        for (var i = 0; i < found.length; i++) {
          var inp = found[i]
          var ratio = ''
          var node = inp
          for (var up = 0; up < 8 && node && node !== document.body; up++) {
            var cls = (node.className || '').toString()
            if (/4_3/.test(cls)) { ratio = '43'; break }
            if (/16_9/.test(cls)) { ratio = '169'; break }
            var txt = norm(node.textContent)
            if (txt.length < 60) {
              if (txt.indexOf('4:3') >= 0) { ratio = '43'; break }
              if (txt.indexOf('16:9') >= 0) { ratio = '169'; break }
            }
            node = node.parentElement
          }
          out.push({
            i: i,
            ratio: ratio,
            accept: (inp.getAttribute('accept') || '').toLowerCase(),
            inDialog: !!currentCoverRoot() && currentCoverRoot().contains(inp),
          })
        }
        return { ok: out.length > 0, count: out.length, inputs: out }
      } catch (err) {
        return { ok: false, count: 0, inputs: [], reason: String(err && err.message ? err.message : err), diag: coverDiag() }
      }
    },

    /** 指定比例的画布里是否真的有图：空占位盒直接 false；有图盒只看盒子内部的 canvas/img（不把邻近画布算进来） */
    coverPanelFilled(ratio) {
      try {
        var hit = findCoverPanel(ratio)
        if (!hit || !hit.box) return { ok: false, filled: false, reason: '没找到画布' }
        var boxCls = (hit.box.className || '').toString()
        if (boxCls.indexOf('empty') >= 0) return { ok: true, filled: false, count: 0 }
        var imgs = hit.box.querySelectorAll('img, canvas')
        var n = 0
        for (var i = 0; i < imgs.length; i++) {
          var el = imgs[i]
          var r = el.getBoundingClientRect()
          if (r.width <= 60 || r.height <= 40) continue
          if ((el.tagName || '').toLowerCase() === 'canvas') {
            if ((el.width || 0) > 50) n++
          } else if ((el.naturalWidth || 0) > 50) {
            n++
          }
        }
        return { ok: true, filled: n > 0, count: n }
      } catch (err) {
        return { ok: false, filled: false, reason: String(err && err.message ? err.message : err) }
      }
    },


    /** 封面弹窗里已经出图的数量（用于确认 4:3 / 16:9 都填上了） */
    coverPreviewCount() {
      // 同样只认可见弹窗：第 1 个视频的残留弹窗里还挂着旧封面图，数出来会骗人
      var dlg = currentCoverRoot() || pickLastVisible(document.querySelectorAll('.cover-editor-panel'))
      if (!dlg) return { ok: false, count: 0 }
      var imgs = dlg.querySelectorAll('img, canvas')
      var n = 0
      for (var i = 0; i < imgs.length; i++) {
        var r = imgs[i].getBoundingClientRect()
        if (r.width > 60 && r.height > 40) n++
      }
      return { ok: true, count: n }
    },

    /**
     * 表单上的封面是否已经设置（**封面弹窗关闭之后**用）。
     *
     * 为什么需要它：表单改成「趁第 1 个视频还在上传就先填好」之后，
     * 后面「添加视频」加第 2~N 个 P 会重渲染任务列表与表单，封面可能被清掉。
     * 弹窗已经关了，coverPreviewCount / coverUploaded 都查不到，只能回到表单项上判断：
     *   - 还写着「添加封面 / 添加主封面」→ 没设置
     *   - 表单项里有大尺寸 img/canvas → 已设置
     */
    coverFormState() {
      var all = document.querySelectorAll('div, span, label')
      var item = null
      for (var i = 0; i < all.length; i++) {
        var dt = directTextOf(all[i])
        if (dt === '封面' || dt === '*封面' || dt === '* 封面') {
          item = all[i].closest('.el-form-item') || all[i].closest('.form-item') || all[i].parentElement
          if (item) break
        }
      }
      if (!item) return { ok: false, reason: '未找到「封面」表单项' }
      var txt = norm(item.textContent)
      var placeholder = txt.indexOf('添加封面') >= 0 || txt.indexOf('添加主封面') >= 0
      var imgs = item.querySelectorAll('img, canvas')
      var n = 0
      for (var j = 0; j < imgs.length; j++) {
        var r = imgs[j].getBoundingClientRect()
        if (r.width > 60 && r.height > 40) n++
      }
      return { ok: true, hasImage: n > 0, count: n, placeholder: placeholder }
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
      var text = norm((document.body && document.body.innerText) || '')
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
        var t = norm((document.body && document.body.innerText) || '')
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

    /**
     * 按关键词（视频文件名，不带扩展名）找到对应的视频卡片，返回可真实点击的中心点。
     *
     * 2026-12-05 用户要求沿用插件逻辑：第 2 个视频起用「添加视频」加进队列后，
     * 必须**点这张卡片**才会切到它的编辑表单（基本设置是跟着当前选中卡片走的）。
     * 与插件 findCardByText 的差别：这里返回坐标，由 Node 侧发真实鼠标事件（isTrusted）。
     */
    findTaskCard(keyword, expectedIndex) {
      var cards = document.querySelectorAll('.task')
      function locate(idx) {
        var card = cards[idx]
        var target = toClickable(card) || card
        target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        var r = target.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) return null
        return {
          ok: true,
          index: idx,
          c: {
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
            w: Math.round(r.width),
            h: Math.round(r.height),
            visible: true,
          },
        }
      }
      // 正式流程按新追加卡片的位置下标定位：1.mp4 绝不会误配到 10.mp4
      if (typeof expectedIndex === 'number' && expectedIndex >= 0) {
        if (cards.length <= expectedIndex) {
          return { ok: false, reason: '新卡片尚未渲染（当前 ' + cards.length + ' 张，期望第 ' + (expectedIndex + 1) + ' 张）' }
        }
        var hit = locate(expectedIndex)
        return hit || { ok: false, reason: '目标卡片不可见（0x0）' }
      }
      // 诊断脚本兼容：优先 title/文本精确相等，其次包含匹配
      var kw = norm(keyword || '')
      if (!kw) return { ok: false, reason: '关键词为空' }
      var pass
      for (pass = 0; pass < 2; pass++) {
        for (var i = 0; i < cards.length; i++) {
          var name = (cards[i].getAttribute && cards[i].getAttribute('title')) || ''
          var t = norm(name || cards[i].textContent)
          var matched = pass === 0 ? t === kw : t.indexOf(kw) >= 0
          if (!matched) continue
          var found = locate(i)
          if (found) return found
        }
      }
      return { ok: false, reason: '未找到包含「' + kw.slice(0, 30) + '」的卡片' }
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
      // 主路径与兜底共用精确 token 判定：绝不把 inactive 里的 active 或 unchecked 里的 checked 当选中
      var clsActive = function (cls) {
        if (!cls) return false
        var parts = String(cls).replace(/^\s+|\s+$/g, '').split(/\s+/)
        for (var k = 0; k < parts.length; k++) {
          var t = parts[k]
          if (t === 'active' || t === 'checked' || t === 'check-radio-v2-box-checked') return true
        }
        return false
      }
      var target = norm(text || '仅自己可见')
      var spans = document.querySelectorAll('.check-radio-v2-name')
      for (var i = 0; i < spans.length; i++) {
        if (norm(spans[i].textContent) !== target) continue
        var container = spans[i].closest('.check-radio-v2-container')
        if (!container) continue
        var box = container.querySelector('.check-radio-v2-box')
        // 注意：选中态类名是 check-radio-v2-box-checked，不是独立的 checked 类。
        var boxCls = box ? (box.className || '').toString() : ''
        var active = clsActive(container.className || '') || clsActive(boxCls)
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
        var act = clsActive(cls)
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
      return {
        open: !!dlg,
        closed: isCoverDialogClosed(),
        heads: document.querySelectorAll('.cover-editor-head').length,
        snapshot: (window.__biliAgentCoverHeads || []).length,
      }
    },

    /** 打开封面弹窗**之前**调用：记下已有的弹窗头，之后用它区分「新弹窗」和「残留弹窗」 */
    snapshotCoverHeads() {
      return snapshotCoverHeads()
    },

    /** 视口尺寸（真实鼠标点击前必须校验坐标在视口内，否则会点到浏览器标签栏把页面关掉） */
    viewport() {
      return { w: window.innerWidth || 0, h: window.innerHeight || 0 }
    },

    /**
     * 兜底激活指定比例的封面面板：真实鼠标点不中时，用元素级 click() 再试一次。
     * 只在当前弹窗里操作，只点面板容器 / 画布，不碰任何删除类按钮。
     */
    activateCoverPanel(ratio) {
      try {
        var hit = findCoverPanel(ratio)
        if (!hit || !hit.box) return { ok: false, reason: '没找到画布' }
        var targets = [hit.box, hit.panel, hit.box.parentElement]
        for (var i = 0; i < targets.length; i++) {
          var el = targets[i]
          if (!el || isSelfPanel(el)) continue
          if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
          if (el.click) el.click()
          var st = coverPanelState(ratio)
          if (st && st.ok && st.active) return { ok: true, how: 'dom-click-' + i, active: true }
        }
        var last = coverPanelState(ratio)
        return { ok: false, reason: '元素级点击后仍不是激活态', active: !!(last && last.active) }
      } catch (err) {
        return { ok: false, reason: 'activateCoverPanel 异常: ' + String(err && err.message ? err.message : err) }
      }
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

    /** 封面确认按钮（「完成」）：先尝试滚入视口，并如实返回中心点是否在视口内 */
    findCoverConfirm() {
      var dlg = findCoverDialog()
      var root = dlg || document
      var labels = ['完成', '确定', '应用', '保存', '保存封面', '确认封面', '完成编辑', '使用此封面']
      var b = null
      var pickedLabel = ''
      for (var i = 0; i < labels.length; i++) {
        var el = findExactText(labels[i], root)
        if (el) {
          var cand = toClickable(el)
          if (cand) { b = cand; pickedLabel = labels[i]; break }
        }
      }
      var footer = root.querySelector('.bcc-dialog__footer, .bcc-dialog [class*="footer"]')
      if (!b && footer) {
        var btns = Array.prototype.slice.call(footer.querySelectorAll('button, [role="button"], [class*="button"], [class*="btn"]'))
          .filter(function (x) { return (x.textContent || '').trim().length > 0 })
        var primary = null
        for (var j = 0; j < btns.length; j++) {
          if (/primary|submit|confirm|main/i.test((btns[j].className || '').toString())) { primary = btns[j]; break }
        }
        var pick = primary || btns[btns.length - 1]
        if (pick) { b = pick; pickedLabel = 'footer兜底' }
      }
      if (b) {
        if (b.scrollIntoView) b.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        window.__biliAgentCoverConfirm = b
        var r = b.getBoundingClientRect()
        var c = centerOf(b)
        var vw = window.innerWidth || 0
        var vh = window.innerHeight || 0
        var inVp = r.width > 0 && r.height > 0 && c.x >= 0 && c.x < vw && c.y >= 0 && c.y < vh
        return { ok: true, label: pickedLabel, enabled: isBtnEnabled(b), c: c, inViewport: inVp }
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

    /** 封面「完成」元素级点击兜底：弹窗被窗口下沿截断时，只点封面弹窗内这个按钮本身，绝不发视口外坐标 */
    clickCoverConfirmDom() {
      var info = api.findCoverConfirm()
      if (!info.ok) return { ok: false, reason: '未找到封面确认按钮' }
      var btn = window.__biliAgentCoverConfirm
      if (!btn || !document.body.contains(btn)) return { ok: false, reason: '封面确认按钮节点已失效' }
      if (!info.enabled) return { ok: false, reason: '封面确认按钮当前不可用（disabled）' }
      if (!btn.click) return { ok: false, reason: '元素不支持 click()' }
      btn.click()
      return { ok: true, how: 'dom-click', label: info.label }
    },

    /** 封面弹窗关闭按钮（跳过封面时用） */
    findCoverClose() {
      var sel = '.cover-editor-head-close, .bcc-dialog__header [class*="close"], [class*="dialog"] [class*="close"], [class*="close-btn"]'
      var dlg = currentCoverRoot()
      var el = dlg ? pickLastVisible(dlg.querySelectorAll(sel)) : pickLastVisible(document.querySelectorAll(sel))
      if (el) return { ok: true, c: centerOf(el) }
      return { ok: false }
    },

    // ---------- 投稿 ----------
    findSubmitButton() {
      // 页面上可能同时存在多个「立即投稿」文本节点（桌面底栏 + 隐藏的移动端布局 / 弹层残留），
      // findExactText 只返回一个，很容易命中隐藏的那个 → rect 0x0 → 点击报「目标不可见」
      // （2026-12-05 12:17 真实投稿：第 1 个视频就死在这）。
      // 这里收集所有候选，只认**可见**的；全都不可见就明确回 ok:false，
      // 让上层能把它当「按钮已消失（提交后页面进入等待态）」的信号，而不是拿 0x0 去点。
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
      if (!cands.length) return { ok: false, reason: 'no-text' }
      var pick = null
      for (var i = 0; i < cands.length; i++) {
        if (cands[i].w > 0 && cands[i].h > 0 && cands[i].enabled) { pick = cands[i]; break }
      }
      if (!pick) for (var j = 0; j < cands.length; j++) if (cands[j].w > 0 && cands[j].h > 0) { pick = cands[j]; break }
      if (!pick) return { ok: false, reason: 'invisible', candidates: cands.length }
      window.__biliAgentSubmit = pick.el

      if (pick.el.scrollIntoView) pick.el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      var r2 = pick.el.getBoundingClientRect()
      // 锚点可能被 teleport 到固定底栏里，scrollIntoView 动不了它 → 整页滚到底再量一次。
      // 坐标必须在视口内，否则 Input.dispatchMouseEvent 点在视口外等于没点
      // （2026-12-05 13:45 实测：按钮 rect.y=1716 而 innerHeight=1076，点了页面毫无反应）。
      if (r2.top < 0 || r2.bottom > window.innerHeight) {
        window.scrollTo(0, document.documentElement.scrollHeight)
        r2 = pick.el.getBoundingClientRect()
      }
      var inView = r2.top >= 0 && r2.bottom <= window.innerHeight && r2.width > 0
      return {
        ok: true,
        enabled: pick.enabled,
        candidates: cands.length,
        inViewport: inView,
        rect: { x: Math.round(r2.left), y: Math.round(r2.top), w: Math.round(r2.width), h: Math.round(r2.height) },
        c: centerOf(pick.el),
      }
    },

    /**
     * 不依赖坐标直接点「立即投稿」（element.click()）。
     * 供「按钮在固定底栏 / 视口外」的场景兜底 —— 真实坐标点在视口外等于没点。
     */
    clickSubmitButton() {
      var el = window.__biliAgentSubmit
      if (!el || !document.body.contains(el)) {
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null)
        var node
        while ((node = walker.nextNode())) {
          if (norm(node.nodeValue) !== '立即投稿') continue
          if (node.parentElement) { el = toClickable(node.parentElement); break }
        }
      }
      if (!el) return { ok: false, reason: '没找到「立即投稿」' }
      el.click()
      return { ok: true, cls: (el.className || '').toString().slice(0, 60) }
    },

    /**
     * 上传/提交阶段状态。用于两个判断：
     *   1. 点「立即投稿」之前必须先等「上传完成」，否则 B站 会进入
     *      「等待视频上传完后会自动提交」的等待态，页面结构全变、后续步骤全部踩空。
     *   2. 点完之后靠 waitAuto 确认提交请求已经被接受。
     */
    uploadStatus() {
      var txt = norm((document.body && document.body.innerText) || '')
      var prog = txt.match(/已上传[:：]\s*[^ ]+/)
      return {
        cards: document.querySelectorAll('.task').length,
        done: txt.indexOf('上传完成') >= 0,
        // 兼容新旧文案：「等待视频上传完后会自动提交」与「等待视频上传完成后自动提交」
        waitAuto: /等待视频上传.{0,8}自动提交/.test(txt),
        submitting: /投稿中|正在提交/.test(txt),
        progress: prog ? prog[0] : '',
      }
    },

    /** 「投稿中」进度文案是否出现（提交生效信号之一） */
    submitProgressShown() {
      var txt = (document.body && document.body.innerText) || ''
      return /投稿中|正在提交/.test(txt)
    },

    /**
     * 提交是否已经真正落地（视频传完 → B站 自动提交完成）。
     *
     * 提前点「立即投稿」之后页面会停在「等待视频上传完后会自动提交」，
     * 这时要判断「真的投出去了没有」：
     *   - 正文出现「投稿成功 / 稿件投递成功 / 投稿完成 / 已提交」→ 落地
     *   - 页面已经离开投稿页（跳到稿件管理/成功页）→ 落地
     * text 为空表示还没落地，Node 侧继续等。
     */
    submitLanded() {
      var txt = (document.body && document.body.innerText) || ''
      var url = location.href || ''
      if (/投稿成功|投递成功|投稿完成|投递完成|稿件已提交|提交成功/.test(txt)) {
        return { url: url, text: '页面出现投稿成功提示' }
      }
      if (url && url.indexOf('/platform/upload/video/frame') < 0) {
        return { url: url, text: '页面已离开投稿页（' + url.slice(0, 80) + '）' }
      }
      return {
        url: url,
        waitAuto: /等待视频上传.{0,8}自动提交/.test(txt),
        submitting: /投稿中|正在提交/.test(txt),
        text: '',
      }
    },

    /**
     * 一稿多P：逐张卡片看上传状态，给「能不能继续」一个可判断、可展示的结果。
     *
     * 为什么不能只数「上传完成」四个字：真实大文件上传时卡片显示的是
     * 「上传中 xx%」，而有的大文件卡在「等待上传」；只要还有卡在传，
     * 用 done === total 就会一直判「没完成」，日志只剩一个 0/2 的干数字
     * （2026-12-05 用户实测 507MB 视频时就是这么卡住的 —— 其实只是还在传）。
     *
     * 所以这里按状态分类，并把每张卡的进度一并返回，供 Node 侧打进日志：
     *   uploading → 上传中 / 有百分比     waiting → 等待上传
     *   failed    → 上传失败              done    → 上传完成
     * settled = 没有卡在传、也没有失败（标签文案认不出来时也能正确收尾）
     */
    allCardsUploaded() {
      var cards = document.querySelectorAll('.task')
      var out = { total: cards.length, done: 0, uploading: 0, waiting: 0, failed: 0, unknown: 0, all: false, detail: [] }
      for (var i = 0; i < cards.length; i++) {
        var raw = (cards[i].innerText || cards[i].textContent || '').replace(/\s+/g, ' ').trim()
        var t = norm(cards[i].textContent)
        var m = raw.match(/(\d{1,3})\s*%/)
        var pct = m ? m[1] + '%' : ''
        var state = 'unknown'
        // 只认明确「上传失败/上传中」状态词，不被标题里的「失败」或「100%」干扰
        if (t.indexOf('上传失败') >= 0) state = 'failed'
        else if (t.indexOf('上传中') >= 0) state = 'uploading'
        else if (t.indexOf('等待上传') >= 0 || t.indexOf('排队') >= 0) state = 'waiting'
        else if (t.indexOf('上传完成') >= 0 || t.indexOf('已完成') >= 0) state = 'done'
        if (state === 'done') out.done++
        else if (state === 'uploading') out.uploading++
        else if (state === 'waiting') out.waiting++
        else if (state === 'failed') out.failed++
        else out.unknown++
        out.detail.push({ i: i, state: state, pct: pct, text: raw.slice(0, 46) })
      }
      out.all = out.total > 0 && out.done === out.total
      // unknown 绝不算 settled：必须所有卡片都明确识别为已传完才放行
      out.settled = out.total > 0 && out.unknown === 0 && out.uploading === 0 && out.waiting === 0 && out.failed === 0
      return out
    },

    findMessageBox() {
      var el = document.querySelector('.el-message-box')
      return { ok: !!el && isVisible(el), text: el ? norm(el.textContent).slice(0, 120) : '' }
    },

    /**
     * 点封面「完成」时 B站 弹的确认框：
     *   「检测到个人空间封面（16:9）未修改
     *     未修改可能导致不同场景封面展示不一致。是否将「4:3封面」的改动同步到「16:9封面」？
     *     ［不同步，手动编辑］［确认同步］」
     *
     * 两个按钮都要能点到：
     *   manual → 「不同步，手动编辑」：B站 自己给的手动编辑入口，点了会切到 16:9 画布，
     *            这时候再传 16:9 的图，就是「两张各传各的」。
     *   sync   → 「确认同步」：把 4:3 的图同步过去（补救路径，只在手动编辑也失败时才用）。
     */
    findCoverNotModified() {
      var norm2 = norm((document.body && document.body.innerText) || '')
      if (norm2.indexOf('未修改') < 0 && norm2.indexOf('确认同步') < 0) return { ok: true, present: false }

      function pickByText(text) {
        var all = document.querySelectorAll('div, span, button, [role="button"]')
        for (var i = 0; i < all.length; i++) {
          if (norm(all[i].textContent) !== norm(text)) continue
          var b = toClickable(all[i])
          if (!b || isSelfPanel(b)) continue
          var r = b.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) continue
          return centerOf(b)
        }
        return null
      }
      var manual = pickByText('不同步，手动编辑')
      var sync = pickByText('确认同步')
      var shown = findExactText('不同步，手动编辑')
      if (!shown) {
        // 给诊断用：把确认框正文抓一段
        var body = norm((document.body && document.body.innerText) || '')
        var at = body.indexOf('未修改')
        return { ok: false, present: true, manual: manual, sync: sync, text: at >= 0 ? body.slice(Math.max(0, at - 20), at + 120) : body.slice(0, 120) }
      }
      return { ok: !!(manual || sync), present: true, manual: manual, sync: sync, text: '检测到封面未修改' }
    },

    /**
     * 封面编辑器里某个比例面板的状态（4:3 = 首页推荐，16:9 = 个人空间）。
     *
     * 2026-12-05 实测的真实结构（当时临时探针 dump，探针脚本已清理）：
     *   .cover-editor-panel-canvas
     *     div.active   → .cover-editor-panel-canvas-title  「首页推荐封面（4:3）」+ .sync.ratio_4_3
     *                    .cover-editor-panel-canvas-image.editor_4_3  → canvas.lower-canvas
     *     div.inactive → 同上，标题「个人空间封面（16:9）」+ .sync.ratio_16_9
     *                    .cover-editor-panel-canvas-image.editor_16_9 → canvas.lower-canvas
     *   .cover-editor-panel-select
     *     .cover-upload → 「上传封面 / 拖拽图片或点击上传」  ← 全弹窗**只有一个**上传入口
     *
     * 也就是说两个比例不是「可切换的标签页」，而是两块画布；上传入口只有一个，
     * 图片只会进**当前 active 的那块画布**。之前一直没传上 16:9 的原因就在这里：
     * 只往「上传封面」塞了两张图，两张都进了当时 active 的 4:3 画布。
     *
     * 「这个比例填上了没有」不在这里判断 —— B站 会给空画布画一张默认封面，
     * 像素/裁切框都看不出「有没有手动改过」。真正的判据是点「完成」时
     * 会不会弹「检测到个人空间封面（16:9）未修改」（见 findCoverNotModified）。
     */
    coverRatioPanel(ratio) {
      // 2026-12-05 第 2 个视频踩坑：旧实现是全局 querySelector 取第一个匹配，
      // 第 1 个视频的残留弹窗会让它读到别的画布；parentElement 为 null 时还会抛异常被吞掉。
      // 现在逻辑都在 coverPanelState 里：只认本次新打开的弹窗、类名→文案→顺序三级兜底、
      // 绝不抛异常、失败带诊断。
      return coverPanelState(ratio)
    },

    /** 全弹窗唯一的「上传封面」入口（图片只进当前 active 的那个比例画布） */
    findCoverUploadEntry() {
      // 同样只在**可见**弹窗里找，且多个候选取最后一个（避免读到第 1 个视频的残留弹窗）
      var roots = []
      var dlg = currentCoverRoot()
      if (dlg) roots.push(dlg)
      roots.push(document)
      var sels = ['.cover-upload .upload-area', '.cover-upload .main-text', '.cover-upload']
      for (var r = 0; r < roots.length; r++) {
        for (var s = 0; s < sels.length; s++) {
          var el = pickLastVisible(roots[r].querySelectorAll(sels[s]))
          if (!el) continue
          if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
          var rr = el.getBoundingClientRect()
          if (rr.width <= 0 || rr.height <= 0) return { ok: false, reason: '「上传封面」入口不可见' }
          return { ok: true, c: centerOf(el) }
        }
      }
      return { ok: false, reason: '没找到「上传封面」入口', diag: coverDiag() }
    },

    /**
     * 任务列表右上角的「添加视频」按钮 —— 分P 的唯一入口。
     *
     * 2026-12-05 实测：点它**直接弹文件选择框**，塞完文件后卡片数 +1，
     * 而主标题仍只有一个 → 同一个稿件里多了一个 P。
     * 不要点「添加分P」：那个只改文案、不展开上传区（此时 .video-entrance 被 display:none）。
     */
    findAddVideoButton() {
      var all = document.querySelectorAll('.task-list-content-btn, button, [role="button"], div, span')
      for (var i = 0; i < all.length; i++) {
        var el = all[i]
        if (isSelfPanel(el)) continue
        if (el.closest && el.closest('.task')) continue
        if (norm(el.textContent) !== '添加视频') continue
        if (!isVisible(el)) continue
        var r = el.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) continue
        if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        return { ok: true, enabled: isBtnEnabled(el), c: centerOf(el), cls: (el.className || '').toString().slice(0, 50) }
      }
      return { ok: false, reason: '没找到「添加视频」按钮' }
    },

    /**
     * 「双比例同步改动」开关的当前状态（只读，诊断用）。
     * 打开后一张图会同时应用到两个比例 —— 本流程要「两张图各传各的」，
     * 所以只能读它、不能替用户打开。
     */
    coverSyncState() {
      var dlg = currentCoverRoot()
      var boxes = dlg ? dlg.querySelectorAll('.sync-checkbox-wrapper') : document.querySelectorAll('.sync-checkbox-wrapper')
      var out = []
      for (var i = 0; i < boxes.length; i++) {
        var cls = (boxes[i].className || '').toString()
        var r = boxes[i].getBoundingClientRect()
        out.push({ cls: cls.slice(0, 60), checked: /(^|\s|-)checked/.test(cls) || !!boxes[i].querySelector('[class*="checked"]'), w: Math.round(r.width) })
      }
      return { ok: out.length > 0, boxes: out }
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
        bodyText: norm((document.body && document.body.innerText) || '').slice(0, 1200),
      }
    },
  }

  window.__biliAgent = api
  return true
})()
