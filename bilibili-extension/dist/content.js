// content.js - B站投稿助手（由 src/ 构建生成，请勿直接修改本文件）
(() => {
  // src/content/config.js
  var SELECTORS = {
    // 标题输入框（主稿件标题）
    titlePrecise: [
      'input[placeholder*="输入标题"]',
      'textarea[placeholder*="输入标题"]',
      'input[placeholder*="填写标题"]',
      'textarea[placeholder*="填写标题"]',
      'input[placeholder*="作品标题"]',
      'textarea[placeholder*="作品标题"]'
    ],
    titleFallback: [
      'input[placeholder*="标题"]',
      'textarea[placeholder*="标题"]',
      '[class*="title"] input',
      '[class*="title"] textarea'
    ],
    titleAny: ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]', '[class*="title"] input'],
    // 可见范围组件（自定义 check-radio-v2）
    visibilityName: ".check-radio-v2-name",
    visibilityContainer: ".check-radio-v2-container",
    visibilityBox: ".check-radio-v2-box",
    // 创作声明下拉
    // 2026 改版：该项改为必填，组件可能不再用 el-select（B站自研 bcc-* 组件），
    // 标签文案也可能带「*」「（必填）」等后缀，所以选择器放宽、文案改为关键词匹配
    declarationSelect: '.el-select, .bcc-select, [class*="select"]',
    declarationTrigger: '.el-select__wrapper, .el-input__inner, [class*="select__wrapper"], [class*="select-inner"], [class*="trigger"]',
    // 文件上传入口
    fileInputSelectors: [
      'input[type="file"][accept*="video"]',
      'input[type="file"][accept*="mp4"]',
      '.upload-area input[type="file"]',
      '[class*="upload"] input[type="file"]',
      '[class*="drop"] input[type="file"]',
      'input[type="file"]'
    ],
    bccUploadWrapper: '.bcc-upload-wrapper input[type="file"]',
    imageFileInput: 'input[type="file"][accept*="image"], input[type="file"][accept*="jpg"], input[type="file"][accept*="png"]',
    // 下拉菜单项
    dropdownItems: '.el-select-dropdown__item, .el-dropdown-menu__item, [class*="dropdown"] [class*="item"], [class*="option"], li',
    // 二次确认弹窗
    messageBox: ".el-message-box",
    // 封面弹窗已知选择器（向后兼容旧版 B站 UI）
    coverDialogKnown: [
      '.el-dialog__wrapper:not([style*="display: none"])',
      '.el-dialog:not([style*="display: none"])',
      '[class*="coverMaker"]:not([style*="display: none"])',
      '[class*="cover-maker"]:not([style*="display: none"])',
      '[class*="coverDialog"]:not([style*="display: none"])',
      '[class*="cover-dialog"]:not([style*="display: none"])',
      '[class*="cover-modal"]:not([style*="display: none"])'
    ],
    // 新版「封面制作」编辑器（bcc-dialog 结构）
    // coverEditorHead 是编辑器头部的稳定锚点（内含「封面制作」文案 + 关闭按钮）
    coverEditorHead: ".cover-editor-head",
    // 确认按钮所在的 footer（新版「完成」按钮在右下角 footer 内）
    coverDialogFooter: '.bcc-dialog__footer, .bcc-dialog [class*="footer"]',
    // 预览图（封面上传完成信号）
    coverPreviewImgs: 'img[src^="blob:"], img[src^="http"], img[src^="data:"]'
  };
  var BUTTON_LABELS = {
    submit: "立即投稿",
    addPart: ["添加视频", "+ 添加视频", "添加分P", "+ 添加分P"],
    coverConfirm: ["完成", "确定", "应用", "保存", "保存封面", "确认封面", "完成编辑", "使用此封面"],
    coverEntry: ["添加封面", "添加主封面", "封面设置", "更换封面", "选择封面", "上传封面"],
    coverFallbackEntry: ["封面", "* 封面", "添加主封面", "添加封面"]
  };
  var TEXT_KEYWORDS = {
    // 目标选项（任一命中即可）。2026 改版把「内容无需标注」缩成「无需标注」，
    // 早期版本还有「不添加创作声明」，都留着，避免每次改文案就得改代码
    declarationTarget: ["内容无需标注", "无需标注", "不添加创作声明", "内容无需添加声明"],
    // 表单项标签（含「必填」标记时也能命中）
    declarationLabel: ["创作声明", "创作者声明"],
    // 标签与目标文案的最大字符数：超过这个长度的元素视为说明段落，不当成标签/选项
    declarationTextLimit: 16,
    coverFeatures: ["上传封面", "拖拽图片", "更换封面", "封面制作", "封面编辑", "封面裁剪", "裁剪封面"],
    submitProgress: ["投稿中", "正在提交"]
  };
  var TIMEOUTS = {
    waitForForm: 6e5,
    // 首个视频表单加载（上传可能很慢）
    waitForFormEditor: 6e4,
    // 分P编辑页表单加载
    titlePrecise: 5e3,
    // 标题精确选择器匹配
    titleFallback: 1e4,
    // 标题模糊选择器匹配
    coverDialogFirst: 15e3,
    // 封面弹窗首次等待
    coverDialogRetry1: 12e3,
    // 封面弹窗重试1
    coverDialogRetry2: 1e4,
    // 封面弹窗重试2
    coverUploaded: 15e3,
    // 封面上传完成等待
    coverGrace: 5e3,
    // 封面上传超时宽限
    coverConfirmBtn: 15e3,
    // 封面确认按钮出现（新版编辑器要等封面处理完才渲染按钮）
    coverConfirmEnabled: 1e4,
    // 封面确认按钮可用
    frameCapture: 3e4,
    // 视频截帧超时（大文件/页面短暂不可见需要更长时间）
    submitWait: 3e4,
    // 立即投稿按钮可用等待
    submitVerify: 15e3,
    // 投稿生效正信号验证（未拿到正信号绝不盲目点第二次）
    dialogGoneMaxTries: 20,
    // 封面弹窗关闭轮询次数
    dialogGoneInterval: 250,
    // 封面弹窗关闭轮询间隔(ms)
    afterFormLoad: 1e3,
    // 表单加载后的稳定等待（后面还有具体元素等待兜底）
    afterTitleSet: 300,
    // 标题填写后的校验等待
    afterPartClick: 2e3,
    // 添加分P后等待
    afterCardAppear: 1e3,
    // 视频卡片出现后等待
    clickDropdownDelay: 500,
    // 下拉点击后等待
    visibilitySettle: 500
    // 可见范围点击后等待
  };
  var STORAGE_KEYS = {
    visibility: "bili_helper_visibility",
    errorReports: "bili_helper_error_reports",
    draftOnly: "bili_helper_draft_only",
    coverFallback: "bili_helper_cover_fallback"
  };
  var VIDEO_EXTENSIONS = [".mp4", ".flv", ".mkv", ".avi", ".mov", ".webm"];

  // src/content/core/find.js
  var normalizeText = (s) => (s || "").replace(/\s+/g, "");
  function isToolbarInput(el) {
    if (!el) return true;
    if (el.closest && (el.closest("#bili-helper-panel") || el.closest(".cover-editor-head") && el.closest('[class*="tool"]'))) return true;
    let node = el;
    for (let depth = 0; node && node !== document.body && depth < 10; depth++) {
      const cls = typeof node.className === "string" ? node.className : "";
      if (/(^|[\s_-])(tool|toolbar|sidebar|menu|tab|sticker)([\s_-]|$)/i.test(cls)) return true;
      const txt = (node.textContent || "").replace(/\s+/g, "");
      if (txt.length < 40 && (txt.includes("贴纸") || txt.includes("滤镜") || txt.includes("模版"))) return true;
      node = node.parentElement;
    }
    return false;
  }
  function findFileInput() {
    const primary = document.querySelectorAll(SELECTORS.bccUploadWrapper);
    for (const inp of primary) if (!isToolbarInput(inp)) return inp;
    for (const sel of SELECTORS.fileInputSelectors) {
      const list = document.querySelectorAll(sel);
      for (const el of list) {
        if (!isToolbarInput(el)) {
          console.log("[B站投稿助手] 找到 file input:", sel);
          return el;
        }
      }
    }
    return null;
  }
  function directTextOf(el) {
    let s = "";
    for (const n of el.childNodes) {
      if (n.nodeType === 3) s += n.nodeValue;
    }
    return s.trim();
  }
  function findExactTextElement(text, root) {
    const target = normalizeText(text);
    if (!target) return null;
    const scope = root || document.body;
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null);
    let bestMatch = null;
    let node;
    while (node = walker.nextNode()) {
      const raw = node.nodeValue;
      if (!raw || !raw.trim()) continue;
      if (!raw.includes(target) && raw.trim().length > target.length + 8) continue;
      const el = node.parentElement;
      if (!el || el.closest && el.closest("#bili-helper-panel")) continue;
      if (normalizeText(directTextOf(el)) !== target) continue;
      if (!bestMatch || el.childNodes.length < bestMatch.childNodes.length) bestMatch = el;
    }
    return bestMatch;
  }
  function findButtonByText(text) {
    const el = findExactTextElement(text);
    return el ? toClickable(el) : null;
  }
  function findButtonInScope(text, scope) {
    const el = findExactTextElement(text, scope);
    return el ? toClickable(el) : null;
  }
  function findCardByText(keyword, opts = {}) {
    const {
      maxTextLen = 200,
      minWidth = 100,
      minHeight = 30,
      maxCandidates = 30,
      maxDepth = 10
    } = opts;
    if (!keyword) return null;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    const candidates = [];
    let node;
    let seen = 0;
    while ((node = walker.nextNode()) && seen < maxCandidates) {
      const raw = node.nodeValue;
      if (!raw || raw.indexOf(keyword) === -1) continue;
      let el = node.parentElement;
      if (!el || el.closest && el.closest("#bili-helper-panel")) continue;
      seen++;
      for (let depth = 0; el && el !== document.body && depth < maxDepth; depth++) {
        if ((el.textContent || "").length > maxTextLen) break;
        const rect = el.getBoundingClientRect();
        if (rect.width >= minWidth && rect.height >= minHeight) {
          candidates.push({ el, area: rect.width * rect.height });
          break;
        }
        el = el.parentElement;
      }
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.area - b.area);
    return candidates[0].el;
  }
  function toClickable(el) {
    let cur = el;
    while (cur && cur !== document.body) {
      const tag = cur.tagName.toLowerCase();
      if (tag === "button" || tag === "a" || cur.getAttribute("role") === "button") {
        return cur;
      }
      const cls = cur.className || "";
      if (typeof cls === "string" && (cls.includes("btn") || cls.includes("button") || cls.includes("link") || cls.includes("cover"))) {
        return cur;
      }
      const style = window.getComputedStyle(cur);
      if (style.cursor === "pointer") {
        return cur;
      }
      cur = cur.parentElement;
    }
    return el;
  }
  function dispatchClickSequence(el) {
    const rect = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      composed: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2
    };
    try {
      el.dispatchEvent(new PointerEvent("pointerdown", { ...opts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
      el.dispatchEvent(new PointerEvent("pointerup", { ...opts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    } catch (e) {
    }
    el.dispatchEvent(new MouseEvent("click", opts));
  }
  function dispatchFullClickSequence(el) {
    const rect = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      composed: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2
    };
    const pointerOpts = { ...opts, pointerId: 1, pointerType: "mouse", isPrimary: true };
    try {
      el.dispatchEvent(new PointerEvent("pointerdown", pointerOpts));
    } catch (e) {
    }
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    try {
      el.dispatchEvent(new PointerEvent("pointerup", pointerOpts));
    } catch (e) {
    }
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
  }
  function findCoverDialog() {
    const isSelfPanel = (el) => el && (el.id === "bili-helper-panel" || el.closest && el.closest("#bili-helper-panel"));
    let lastVisibleEditorDialog = null;
    for (const head of document.querySelectorAll(SELECTORS.coverEditorHead)) {
      if (isSelfPanel(head)) continue;
      let node = head.parentElement;
      let dialogRoot = null;
      while (node && node !== document.body) {
        if (node.id === "bili-helper-panel") break;
        const cls = (node.className || "").toString().toLowerCase();
        if (cls.includes("dialog") || cls.includes("modal")) dialogRoot = node;
        node = node.parentElement;
      }
      if (dialogRoot) {
        const style = window.getComputedStyle(dialogRoot);
        const rect = dialogRoot.getBoundingClientRect();
        if (style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0) {
          lastVisibleEditorDialog = dialogRoot;
        }
      }
    }
    if (lastVisibleEditorDialog) return lastVisibleEditorDialog;
    const known = document.querySelector(SELECTORS.coverDialogKnown.join(", "));
    if (known && !isSelfPanel(known)) return known;
    const candidates = [];
    const imgInputs = document.querySelectorAll(SELECTORS.imageFileInput);
    for (const inp of imgInputs) {
      if (isSelfPanel(inp)) continue;
      if (inp.offsetParent !== null || inp.closest('[style*="display: none"]') === null) {
        candidates.push(inp);
      }
    }
    if (candidates.length === 0) {
      const allEls = document.querySelectorAll("div, section, aside");
      for (const el of allEls) {
        if (isSelfPanel(el)) continue;
        const text = el.textContent || "";
        if (text.length < 500 && (TEXT_KEYWORDS.coverFeatures.some((kw) => text.includes(kw)) || text.includes("封面") && text.includes("裁剪"))) {
          candidates.push(el);
        }
      }
    }
    if (candidates.length === 0) {
      const canvases = document.querySelectorAll("canvas");
      for (const cvs of canvases) {
        if (isSelfPanel(cvs)) continue;
        const style = window.getComputedStyle(cvs);
        if (style.display !== "none" && cvs.width > 100 && cvs.height > 100) {
          candidates.push(cvs);
        }
      }
    }
    for (const el of candidates) {
      let node = el;
      let outermostDialog = null;
      let firstOverlay = null;
      while (node && node !== document.body) {
        if (node.id === "bili-helper-panel") break;
        const style = window.getComputedStyle(node);
        const cls = (node.className || "").toString().toLowerCase();
        const zIndex = parseInt(style.zIndex) || 0;
        const visible = style.display !== "none" && style.visibility !== "hidden";
        const isDialogish = cls.includes("dialog") || cls.includes("modal") || node.getAttribute("role") === "dialog" || node.getAttribute("role") === "alertdialog";
        const isOverlay = isDialogish || style.position === "fixed" || style.position === "absolute" || cls.includes("overlay") || cls.includes("popup") || cls.includes("drawer") || cls.includes("mask") || cls.includes("crop") || cls.includes("cover") || zIndex > 50;
        if (visible && isDialogish) outermostDialog = node;
        if (visible && isOverlay && !firstOverlay) firstOverlay = node;
        node = node.parentElement;
      }
      if (outermostDialog) return outermostDialog;
      if (firstOverlay) return firstOverlay;
    }
    const allContainers = document.querySelectorAll("div, section, aside, article");
    for (const ov of allContainers) {
      if (isSelfPanel(ov)) continue;
      const style = window.getComputedStyle(ov);
      if (style.position !== "fixed" && style.position !== "absolute") continue;
      if (style.display === "none" || style.visibility === "hidden") continue;
      const zIndex = parseInt(style.zIndex) || 0;
      if (zIndex < 50) continue;
      const text = ov.textContent || "";
      if (text.includes("封面") || text.includes("裁剪") || ov.querySelector('input[type="file"], canvas, img[src^="blob:"]')) {
        return ov;
      }
    }
    return null;
  }

  // src/content/core/wait.js
  function sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal && signal.aborted) return resolve(false);
      let timer = null;
      const onAbort = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(false);
      };
      timer = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(true);
      }, ms);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  async function waitFor(condition, timeout = 8e3, interval = 300, signal) {
    const start = Date.now();
    for (; ; ) {
      if (signal && signal.aborted) return null;
      const res = condition();
      if (res) return res;
      if (Date.now() - start >= timeout) return null;
      const completed = await sleep(Math.min(interval, Math.max(0, timeout - (Date.now() - start))), signal);
      if (!completed) return null;
    }
  }
  function waitForElement(selectors, timeout = 3e4, signal) {
    const selectorList = Array.isArray(selectors) ? selectors : [selectors];
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(new Error("等待已取消"));
      for (const sel of selectorList) {
        const el = document.querySelector(sel);
        if (el) return resolve(el);
      }
      let settled = false;
      let timer = null;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        observer.disconnect();
        if (signal) signal.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(new Error("等待已取消")));
      const observer = new MutationObserver(() => {
        for (const sel of selectorList) {
          const el = document.querySelector(sel);
          if (el) return finish(() => resolve(el));
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      timer = setTimeout(() => finish(() => reject(new Error("等待元素超时"))), timeout);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  function waitForElementByText(keyword, timeout = 6e4, signal) {
    const check = () => findCardByText(keyword, { maxTextLen: 200, minWidth: 100, minHeight: 30 });
    const existing = check();
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(new Error("等待已取消"));
      let settled = false;
      let timer = null;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        obs.disconnect();
        if (signal) signal.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(new Error("等待已取消")));
      const obs = new MutationObserver(() => {
        const el = check();
        if (el) finish(() => resolve(el));
      });
      obs.observe(document.body, { childList: true, subtree: true });
      timer = setTimeout(() => finish(() => reject(new Error(`等待「${keyword}」超时`))), timeout);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  // src/content/core/title.js
  var VIDEO_EXT_RE = /\.(?:mp4|flv|mkv|avi|mov|webm|blv|m4s)$/i;
  function limitTitle(text, max = 80) {
    return Array.from(text || "").slice(0, max).join("");
  }
  function cleanTitle(fileName) {
    const name = String(fileName || "").replace(VIDEO_EXT_RE, "");
    let title = name.replace(/^(?:\d{4}[-_]\d{2}[-_]\d{2})\s*[_\s]*/, "").trim();
    for (let round = 0; round < 4; round++) {
      const before = title;
      title = title.replace(/(?:\s*_*\s*合并版)+$/g, "").replace(/\s*_\s*\d{6}$/, "").replace(/\s*_?\s*\d{4}[-_]\d{2}[-_]\d{2}$/, "").replace(/[\s_]+$/g, "").trim();
      if (title === before) break;
    }
    return limitTitle(title || name);
  }
  function parseTitle(fileName) {
    const name = String(fileName || "").replace(VIDEO_EXT_RE, "");
    const dateMatch = name.match(/(\d{4})[-_](\d{2})[-_](\d{2})/);
    const title = cleanTitle(fileName);
    const raw = dateMatch && title !== name ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]} ${title}` : title;
    return limitTitle(raw);
  }

  // src/content/core/storage.js
  var memoryFallback = {};
  var migrateChain = Promise.resolve();
  var migratedKeys = /* @__PURE__ */ new Set();
  function hasChromeStorage() {
    try {
      return typeof chrome !== "undefined" && !!(chrome.storage && chrome.storage.local);
    } catch {
      return false;
    }
  }
  function getStoredValue(key, defaultValue = void 0) {
    if (hasChromeStorage()) {
      return new Promise((resolve) => {
        chrome.storage.local.get([key], (items) => {
          if (chrome.runtime && chrome.runtime.lastError) {
            resolve(memoryFallback[key] !== void 0 ? memoryFallback[key] : defaultValue);
            return;
          }
          resolve(items && items[key] !== void 0 ? items[key] : defaultValue);
        });
      });
    }
    return Promise.resolve(memoryFallback[key] !== void 0 ? memoryFallback[key] : defaultValue);
  }
  function setStoredValue(key, value) {
    memoryFallback[key] = value;
    if (hasChromeStorage()) {
      return new Promise((resolve) => {
        chrome.storage.local.set({ [key]: value }, () => resolve());
      });
    }
    return Promise.resolve();
  }
  function migrateLegacyLocalStorage(keys) {
    const pending = (Array.isArray(keys) ? keys : []).filter((k) => k && !migratedKeys.has(k));
    if (!pending.length) return migrateChain;
    for (const k of pending) migratedKeys.add(k);
    migrateChain = migrateChain.then(async () => {
      if (!hasChromeStorage() || typeof localStorage === "undefined") return;
      for (const key of pending) {
        try {
          const raw = localStorage.getItem(key);
          if (raw === null) continue;
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = raw;
          }
          const existing = await getStoredValue(key, void 0);
          if (existing === void 0) await setStoredValue(key, parsed);
          localStorage.removeItem(key);
        } catch {
        }
      }
    }).catch(() => {
    });
    return migrateChain;
  }
  function getAllowedVisibility(raw) {
    return raw === "公开可见" || raw === "仅自己可见" || raw === "仅互关可见" ? raw : "仅自己可见";
  }

  // src/content/core/errorReport.js
  function appendLogLine(el, msg, maxLines = MAX_LOG_BUFFER) {
    if (!el) return;
    const next = (el.textContent ? el.textContent + "\n" : "") + String(msg);
    el.textContent = next.split("\n").slice(-maxLines).join("\n");
    if (typeof el.scrollTop === "number" && "scrollHeight" in el) el.scrollTop = el.scrollHeight;
  }
  function redactPageUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      return u.origin + u.pathname;
    } catch {
      return "";
    }
  }
  var logBuffer = [];
  var MAX_LOG_BUFFER = 300;
  var currentStep = null;
  var isUploading = false;
  function setCurrentStep(step) {
    currentStep = step;
  }
  function setIsUploading(v) {
    isUploading = v;
  }
  async function runStep(name, fn, ...args) {
    currentStep = { name, source: fn.toString() };
    return fn(...args);
  }
  function collectDomSnapshot() {
    const snap = {};
    const grab = (key, selectors) => {
      try {
        const el = document.querySelector(selectors);
        snap[key] = el ? el.outerHTML.slice(0, 600) : null;
      } catch (e) {
        snap[key] = null;
      }
    };
    grab("标题框", SELECTORS.titleAny.join(", "));
    grab("可见范围radio", SELECTORS.visibilityContainer);
    grab("创作声明select", SELECTORS.declarationSelect);
    grab("上传file input", 'input[type="file"]');
    const coverDialog = findCoverDialog();
    snap["封面弹窗"] = coverDialog ? coverDialog.outerHTML.slice(0, 1200) : null;
    const coverFooter = document.querySelector(SELECTORS.coverDialogFooter);
    snap["封面弹窗footer"] = coverFooter ? coverFooter.outerHTML.slice(0, 600) : null;
    if (coverDialog) {
      const btnTexts = Array.from(coverDialog.querySelectorAll('button, [class*="btn"], [class*="button"], [role="button"]')).map((b) => (b.textContent || "").trim().replace(/\s+/g, " ")).filter(Boolean);
      snap["封面弹窗按钮文案"] = btnTexts.length ? JSON.stringify(btnTexts.slice(0, 20)) : null;
    }
    const submitBtn = findButtonByText("立即投稿");
    snap["立即投稿按钮"] = submitBtn ? submitBtn.outerHTML.slice(0, 300) : null;
    return snap;
  }
  var reportWriteQueue = Promise.resolve();
  async function loadErrorReports() {
    await migrateLegacyLocalStorage([STORAGE_KEYS.errorReports, STORAGE_KEYS.visibility]);
    const list = await getStoredValue(STORAGE_KEYS.errorReports, []);
    return Array.isArray(list) ? list : [];
  }
  function recordError(err, extra) {
    let dom = {};
    try {
      dom = collectDomSnapshot();
    } catch (e) {
      dom = { _error: String(e) };
    }
    const report = {
      time: (/* @__PURE__ */ new Date()).toLocaleString(),
      url: redactPageUrl(typeof location !== "undefined" ? location.href : ""),
      step: currentStep ? currentStep.name : "unknown",
      error: err && err.message ? err.message : String(err),
      stack: err && err.stack ? err.stack.split("\n").slice(0, 5).join("\n") : "",
      logTail: logBuffer.slice(-40),
      dom,
      source: currentStep ? currentStep.source.slice(0, 4e3) : "",
      extra: extra || {}
    };
    reportWriteQueue = reportWriteQueue.then(async () => {
      const list = await loadErrorReports();
      list.push(report);
      while (list.length > 5) list.shift();
      await setStoredValue(STORAGE_KEYS.errorReports, list);
    }).catch((e) => {
      console.log("[B站投稿助手] 保存错误报告失败:", e);
    });
    return report;
  }
  function formatReportMarkdown(report) {
    const lines = [];
    lines.push("# B站投稿助手 · 错误报告");
    lines.push("");
    lines.push("## 基本信息");
    lines.push(`- 时间: ${report.time}`);
    lines.push(`- 页面: ${report.url}`);
    lines.push(`- 出错步骤: ${report.step}`);
    lines.push(`- 错误: ${report.error}`);
    if (report.stack) {
      lines.push("");
      lines.push("## 调用栈（前5行）");
      lines.push("```");
      lines.push(report.stack);
      lines.push("```");
    }
    if (Object.keys(report.extra || {}).length) {
      lines.push("");
      lines.push("## 附加上下文");
      for (const [k, v] of Object.entries(report.extra)) {
        lines.push(`- ${k}: ${v}`);
      }
    }
    lines.push("");
    lines.push("## 日志（尾部40条）");
    lines.push("```");
    lines.push((report.logTail || []).join("\n") || "(无日志)");
    lines.push("```");
    lines.push("");
    lines.push("## 出错瞬间 DOM 快照（选择器定位用）");
    for (const [key, html] of Object.entries(report.dom || {})) {
      lines.push(`### ${key}`);
      lines.push(html ? "```html\n" + html + "\n```" : "`(未找到)`");
    }
    lines.push("");
    lines.push("## 出错步骤源码");
    lines.push("```js");
    lines.push(report.source || "(无)");
    lines.push("```");
    return lines.join("\n");
  }

  // src/content/steps/upload.js
  async function stepUploadFile(file, onLog) {
    onLog("查找上传入口...");
    const fileInput = findFileInput();
    if (!fileInput) {
      throw new Error("未找到文件上传入口，请确认已在B站投稿页面");
    }
    onLog("找到上传入口，正在设置文件...");
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "files").set;
    if (nativeSetter) {
      nativeSetter.call(fileInput, dataTransfer.files);
    } else {
      fileInput.files = dataTransfer.files;
    }
    fileInput.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    fileInput.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    onLog("文件已选择，等待上传...");
  }

  // src/content/steps/form.js
  var toArray = (v) => (Array.isArray(v) ? v : [v]).filter(Boolean);
  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    let node = el;
    for (let i = 0; i < 10 && node && node !== document.body; i++) {
      const s = window.getComputedStyle(node);
      if (s.display === "none" || s.visibility === "hidden") return false;
      node = node.parentElement;
    }
    return true;
  }
  function findLabelElement(labels, maxLen) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    let node;
    let best = null;
    while (node = walker.nextNode()) {
      const t = normalizeText(node.nodeValue);
      if (!t || t.length > maxLen) continue;
      if (!labels.some((l) => t.includes(normalizeText(l)))) continue;
      const el = node.parentElement;
      if (!el || el.closest && el.closest("#bili-helper-panel")) continue;
      if (!isVisible(el)) continue;
      if (!best || (el.textContent || "").length < (best.textContent || "").length) best = el;
    }
    return best;
  }
  async function stepWaitForForm(onLog) {
    onLog("等待表单加载...");
    await waitForElement(SELECTORS.titleAny, TIMEOUTS.waitForForm);
    await sleep(TIMEOUTS.afterFormLoad);
    onLog("表单已加载，开始设置");
  }
  async function stepSetTitle(title, onLog) {
    onLog(`填写标题: ${title}`);
    let input;
    try {
      input = await waitForElement(SELECTORS.titlePrecise, TIMEOUTS.titlePrecise);
    } catch (err) {
    }
    if (!input) {
      try {
        input = await waitForElement(SELECTORS.titleFallback, TIMEOUTS.titleFallback);
      } catch (err) {
        throw new Error("未找到标题输入框，已中止该视频投稿（避免空标题/错误标题投出）");
      }
    }
    const proto = input.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    const applyTitle = () => {
      if (setter) setter.call(input, title);
      else input.value = title;
      input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    };
    applyTitle();
    await sleep(TIMEOUTS.afterTitleSet);
    if ((input.value || "").trim() !== title.trim()) {
      applyTitle();
      await sleep(TIMEOUTS.afterTitleSet);
    }
    if ((input.value || "").trim() !== title.trim()) {
      throw new Error(`标题填写后未生效（当前值: ${input.value || "(空)"}），已中止该视频投稿`);
    } else {
      onLog("标题已填写");
    }
  }
  async function stepSetDeclaration(onLog) {
    const labels = toArray(TEXT_KEYWORDS.declarationLabel || "创作声明");
    const targets = toArray(TEXT_KEYWORDS.declarationTarget || "无需标注");
    const maxLen = TEXT_KEYWORDS.declarationTextLimit || 16;
    onLog("设置创作声明...");
    const dbg = (...args) => {
      try {
        console.log("[声明诊断]", ...args);
      } catch (e) {
      }
    };
    const descEl = (el) => {
      if (!el) return "null";
      const cls = (el.className || "").toString().trim().replace(/\s+/g, ".");
      const r = el.getBoundingClientRect();
      const txt = (el.textContent || "").replace(/\s+/g, "").slice(0, 20);
      return `<${el.tagName.toLowerCase()}${cls ? "." + cls.slice(0, 40) : ""}> ${Math.round(r.width)}x${Math.round(r.height)} "${txt}"`;
    };
    dbg("开始", { labels, targets, maxLen });
    const labelEl = findLabelElement(labels, maxLen);
    dbg("标签", descEl(labelEl));
    if (!labelEl) {
      throw new Error("未找到「创作声明」标签（必填项未确认），已中止该视频投稿");
    }
    let row = labelEl;
    let selectEl = null;
    for (let i2 = 0; i2 < 6 && row && row !== document.body; i2++) {
      selectEl = row.querySelector(SELECTORS.declarationSelect);
      if (selectEl) break;
      row = row.parentElement;
    }
    const scope = row && row !== document.body ? row : labelEl.parentElement;
    dbg("下拉", descEl(selectEl), "| 行容器", descEl(scope));
    const valueShown = () => {
      if (!scope) return false;
      const norms = targets.map(normalizeText);
      const hit = (v) => norms.some((x) => v === x || v.includes(x));
      for (const inp of scope.querySelectorAll("input, textarea")) {
        const v = normalizeText(inp.value || "");
        if (v && hit(v)) return true;
      }
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null);
      let node;
      while (node = walker.nextNode()) {
        const t = normalizeText(node.nodeValue);
        if (!t || t.length > maxLen) continue;
        if (!hit(t)) continue;
        if (!isVisible(node.parentElement)) continue;
        return true;
      }
      return false;
    };
    if (valueShown()) {
      dbg("行内已有目标值，跳过");
      onLog("创作声明已是目标状态，无需操作");
      return;
    }
    const findOption = () => {
      const norms = targets.map(normalizeText);
      const maxHitLen = Math.min(maxLen, Math.min(...norms.map((t) => t.length)) + 4);
      let best = null;
      for (const root of [scope, document]) {
        if (!root) continue;
        for (const el of root.querySelectorAll('[class*="option"], li')) {
          const cls = (el.className || "").toString();
          if (/hover-tips|tooltip|wrapper/i.test(cls)) continue;
          if (el.closest && el.closest("#bili-helper-panel")) continue;
          if (labelEl.contains(el)) continue;
          const t = normalizeText(el.textContent);
          if (!t || t.length > maxHitLen) continue;
          const exact = norms.includes(t);
          if (!exact && !norms.some((x) => t.includes(x))) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || !isVisible(el)) continue;
          const looksOption = /bcc-option|option-item|(^|[-_ ])option([-_ ]|$)/i.test(cls) ? 0 : 1;
          const score = (exact ? 0 : 1e3) + looksOption * 10 + t.length + el.childElementCount * 0.1;
          if (!best || score < best.score) best = { el, score };
        }
        if (best) return best.el;
      }
      return null;
    };
    const optionStillVisible = () => !!findOption();
    const isApplied = async () => {
      const closed = await waitFor(() => optionStillVisible() ? null : true, 1500, 100);
      if (!closed) return false;
      return !!await waitFor(valueShown, 600, 100);
    };
    const pickAndApply = async () => {
      let opt = await waitFor(findOption, 1e3, 100);
      if (!opt) return "no-option";
      dbg("  命中选项", descEl(opt));
      dispatchFullClickSequence(opt);
      if (await isApplied()) return "ok";
      opt = findOption();
      if (!opt) return "closed-but-empty";
      opt.click();
      return await isApplied() ? "ok" : "failed";
    };
    const tryOpenAndPick = async (opener, useSequence) => {
      if (useSequence) dispatchFullClickSequence(opener);
      else opener.click();
      const r = await pickAndApply();
      const msg = r === "ok" ? "成功" : r === "no-option" ? "没找到选项（下拉没打开）" : r === "closed-but-empty" ? "点了，菜单关了但值没写进去" : "点了，值仍未生效";
      dbg(`  → ${msg}`);
      return r === "ok";
    };
    const openers = [];
    if (selectEl) openers.push(selectEl.querySelector(SELECTORS.declarationTrigger), selectEl);
    openers.push(labelEl, scope, scope && scope.parentElement);
    const deadline = Date.now() + 12e3;
    let i = 0;
    for (const opener of openers) {
      i++;
      if (!opener || Date.now() > deadline) continue;
      dbg(`尝试 #${i}`, descEl(opener));
      if (await tryOpenAndPick(opener, false)) {
        onLog("创作声明已设置为「内容无需标注」");
        return;
      }
      if (Date.now() > deadline) break;
      dbg(`尝试 #${i} 指针序列`, descEl(opener));
      if (await tryOpenAndPick(opener, true)) {
        onLog("创作声明已设置为「内容无需标注」");
        return;
      }
    }
    const flat = findLabelElement(targets, maxLen);
    dbg("平铺兜底", descEl(flat));
    if (flat && flat !== labelEl) {
      dispatchFullClickSequence(flat);
      if (await isApplied()) {
        onLog("创作声明已设置为「内容无需标注」（平铺选项）");
        return;
      }
    }
    onLog("提示: 未能自动设置创作声明，请在页面上手动选择");
    try {
      const near = [];
      for (const el of document.querySelectorAll("div, span, label")) {
        const t = (el.textContent || "").replace(/\s+/g, "");
        if (!t.includes("声明") || t.length > 30) continue;
        if (!isVisible(el)) continue;
        near.push(descEl(el));
        if (near.length >= 6) break;
      }
      dbg("失败快照·含「声明」元素:", near.length ? near.join(" ｜ ") : "(无)");
      const sels = [];
      for (const el of document.querySelectorAll('[class*="select"], [class*="dropdown"], [class*="option"], [class*="list"]')) {
        if (!isVisible(el)) continue;
        sels.push(descEl(el));
        if (sels.length >= 8) break;
      }
      dbg("失败快照·下拉类元素:", sels.length ? sels.join(" ｜ ") : "(无)");
      dbg("失败快照·bcc-select HTML:", (selectEl ? selectEl.outerHTML : "(无)").replace(/\s+/g, " ").slice(0, 900));
    } catch (e) {
    }
    throw new Error("未能自动设置创作声明（必填项未确认），已中止该视频投稿");
  }
  function hasActiveVisibilityClass(cls) {
    if (typeof cls !== "string" || !cls) return false;
    const tokens = cls.trim().split(/\s+/);
    return tokens.some((t) => t === "active" || t === "checked" || t === "check-radio-v2-box-checked");
  }
  var VISIBILITY_ALLOWED_TARGETS = ["公开可见", "仅自己可见", "仅互关可见"];
  function isClassSelected(container) {
    if (!container) return false;
    if (hasActiveVisibilityClass((container.className || "").toString())) return true;
    const box = container.querySelector(SELECTORS.visibilityBox);
    return !!(box && hasActiveVisibilityClass((box.className || "").toString()));
  }
  function findTargetVisibilityContainer(text) {
    const nameSpans = document.querySelectorAll(SELECTORS.visibilityName);
    for (const span of nameSpans) {
      if (span.textContent.trim() === text) {
        const container = span.closest(SELECTORS.visibilityContainer);
        if (container && !(container.closest && container.closest("#bili-helper-panel"))) return container;
      }
    }
    const allEls = document.querySelectorAll("div, span, label");
    for (const el of allEls) {
      if (el.closest && el.closest("#bili-helper-panel")) continue;
      const directText = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim();
      if (directText === text) {
        const c = el.closest(SELECTORS.visibilityContainer) || el.parentElement;
        if (c) return c;
      }
    }
    return null;
  }
  async function ensureVisibilityExpanded(onLog, text) {
    const visibleTarget = () => {
      const c = findTargetVisibilityContainer(text);
      if (!c) return null;
      const r = c.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? c : null;
    };
    const already = visibleTarget();
    if (already) return already;
    let toggle = null;
    const settingBox = document.querySelector(".setting");
    if (settingBox && settingBox.previousElementSibling) {
      const prev = settingBox.previousElementSibling;
      toggle = prev.querySelector(".label") || prev;
    }
    if (!toggle) {
      const all = document.querySelectorAll("div, span, label");
      for (const el of all) {
        if (el.closest && el.closest("#bili-helper-panel")) continue;
        const t = normalizeText(el.textContent);
        if (!t.startsWith("更多设置") || t.length > 40) continue;
        const row = el.closest(".title");
        toggle = row || toClickable(el) || el;
        break;
      }
    }
    if (!toggle) throw new Error("未找到「更多设置」展开按钮，无法设置可见范围，已中止投稿");
    onLog("展开「更多设置」...");
    toggle.click();
    const expanded = await waitFor(() => visibleTarget(), 6e3, 150);
    if (!expanded) throw new Error("「更多设置」展开超时（可见范围区域仍不可见），已中止投稿");
    return expanded;
  }
  async function stepSetVisibility(onLog, targetText) {
    const text = targetText || "仅自己可见";
    if (!VISIBILITY_ALLOWED_TARGETS.includes(text)) {
      throw new Error(`不支持的可见范围目标「${text}」，已中止投稿`);
    }
    onLog(`设置可见范围为「${text}」...`);
    let container = await ensureVisibilityExpanded(onLog, text);
    if (!isClassSelected(container)) {
      container.click();
      let applied = await waitFor(() => isClassSelected(findTargetVisibilityContainer(text) || container) ? true : null, 5e3, 100);
      if (!applied) {
        onLog("首次点击未确认选中，尝试事件序列重试一次...");
        container = findTargetVisibilityContainer(text) || container;
        dispatchFullClickSequence(container);
        applied = await waitFor(() => isClassSelected(findTargetVisibilityContainer(text) || container) ? true : null, 4e3, 100);
      }
      if (!applied) {
        throw new Error(`可见范围「${text}」点击后未确认选中，已中止投稿（防止按默认/公开可见误发布）`);
      }
    }
    const finalContainer = findTargetVisibilityContainer(text) || container;
    if (!isClassSelected(finalContainer)) {
      throw new Error(`可见范围「${text}」终检未处于选中状态，已中止投稿`);
    }
    onLog(`可见范围已设置为「${text}」并校验通过`);
    await sleep(TIMEOUTS.visibilitySettle);
  }

  // src/content/core/mp4.js
  function u16At(u8, off) {
    return u8[off] << 8 | u8[off + 1];
  }
  function u32At(u8, off) {
    return (u8[off] << 24 | u8[off + 1] << 16 | u8[off + 2] << 8 | u8[off + 3]) >>> 0;
  }
  function u64At(u8, off) {
    return u32At(u8, off) * 4294967296 + u32At(u8, off + 4);
  }
  function typeAt(u8, off) {
    return String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
  }
  function* iterateBoxes(u8, start, end) {
    let off = start;
    while (off + 8 <= end) {
      let size = u32At(u8, off);
      let headerSize = 8;
      if (size === 1) {
        if (off + 16 > end) return;
        size = u64At(u8, off + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = end - off;
      }
      if (size < headerSize || off + size > end) return;
      yield { type: typeAt(u8, off + 4), start: off, size, headerSize, contentStart: off + headerSize, contentEnd: off + size };
      off += size;
    }
  }
  function* scanTopBoxHeaders(u8, start, end) {
    let off = start;
    while (off + 8 <= end) {
      let size = u32At(u8, off);
      let headerSize = 8;
      if (size === 1) {
        if (off + 16 > end) return;
        size = u64At(u8, off + 8);
        headerSize = 16;
      }
      if (size < headerSize) return;
      yield { type: typeAt(u8, off + 4), start: off, size, headerSize };
      if (size === 0) return;
      off += size;
    }
  }
  var hex2 = (n) => n.toString(16).padStart(2, "0");
  var MAX_MOOV_BYTES = 64 * 1024 * 1024;
  var MAX_SAMPLE_COUNT = 10 * 1e3 * 1e3;
  var MAX_TABLE_ROWS = 2 * 1e3 * 1e3;
  function checkTableBounds(box, headerBytes, entryBytes, count, label, cap) {
    if (!box || typeof box.contentEnd !== "number" || typeof box.contentStart !== "number") {
      throw new Error(`${label} 表缺失`);
    }
    if (!Number.isInteger(count) || count < 0 || count > cap) {
      throw new Error(`${label} 表项数量超过安全上限`);
    }
    const entriesStart = box.contentStart + headerBytes;
    if (entriesStart > box.contentEnd || entriesStart + count * entryBytes > box.contentEnd) {
      throw new Error(`${label} 表项数量超出 box 边界`);
    }
  }
  function parseStsd(buf, stsd) {
    for (const entry of iterateBoxes(buf, stsd.contentStart + 8, stsd.contentEnd)) {
      if (entry.type === "avc1" || entry.type === "avc3") {
        const width = u16At(buf, entry.contentStart + 24);
        const height = u16At(buf, entry.contentStart + 26);
        let avcC = null;
        for (const child of iterateBoxes(buf, entry.contentStart + 78, entry.contentEnd)) {
          if (child.type === "avcC") {
            avcC = child;
            break;
          }
        }
        if (!avcC || avcC.contentEnd - avcC.contentStart < 4) continue;
        const p = avcC.contentStart;
        const codec = "avc1." + hex2(buf[p + 1]) + hex2(buf[p + 2]) + hex2(buf[p + 3]);
        const description = buf.slice(avcC.contentStart, avcC.contentEnd);
        return { codec, description, width, height };
      }
      if (entry.type === "hev1" || entry.type === "hvc1") {
        return { unsupported: `HEVC(${entry.type}) 编码暂不支持 WebCodecs 截帧` };
      }
    }
    return null;
  }
  function parseMoovVideoTrack(moov) {
    let top = null;
    for (const b of iterateBoxes(moov, 0, moov.length)) {
      top = b;
      break;
    }
    if (!top || top.type !== "moov") return null;
    for (const trak of iterateBoxes(moov, top.contentStart, top.contentEnd)) {
      if (trak.type !== "trak") continue;
      const track = parseTrak(moov, trak);
      if (track) return track;
    }
    return null;
  }
  function parseTrak(buf, trak) {
    let mdia = null;
    for (const b of iterateBoxes(buf, trak.contentStart, trak.contentEnd)) {
      if (b.type === "mdia") {
        mdia = b;
        break;
      }
    }
    if (!mdia) return null;
    let hdlr = null, mdhd = null, minf = null;
    for (const b of iterateBoxes(buf, mdia.contentStart, mdia.contentEnd)) {
      if (b.type === "hdlr") hdlr = b;
      else if (b.type === "mdhd") mdhd = b;
      else if (b.type === "minf") minf = b;
    }
    if (!hdlr || !mdhd || !minf) return null;
    if (hdlr.contentEnd - hdlr.contentStart < 12 || typeAt(buf, hdlr.contentStart + 8) !== "vide") return null;
    const mdhdVersion = buf[mdhd.contentStart];
    const timescaleOffset = mdhdVersion === 1 ? 20 : 12;
    if (mdhd.contentStart + timescaleOffset + 4 > mdhd.contentEnd) return null;
    const timescale = u32At(buf, mdhd.contentStart + timescaleOffset);
    if (!timescale) return null;
    let stbl = null;
    for (const b of iterateBoxes(buf, minf.contentStart, minf.contentEnd)) {
      if (b.type === "stbl") {
        stbl = b;
        break;
      }
    }
    if (!stbl) return null;
    const t = {};
    for (const b of iterateBoxes(buf, stbl.contentStart, stbl.contentEnd)) {
      t[b.type] = b;
    }
    if (!t.stsd || !t.stts || !t.stsc || !t.stsz || !(t.stco || t.co64)) return null;
    const codecInfo = parseStsd(buf, t.stsd);
    if (!codecInfo) return null;
    if (codecInfo.unsupported) return { unsupported: codecInfo.unsupported };
    const sttsCount = u32At(buf, t.stts.contentStart + 4);
    checkTableBounds(t.stts, 8, 8, sttsCount, "stts", MAX_TABLE_ROWS);
    const sttsPairs = [];
    for (let i = 0; i < sttsCount; i++) {
      const off = t.stts.contentStart + 8 + i * 8;
      sttsPairs.push({ count: u32At(buf, off), delta: u32At(buf, off + 4) });
    }
    let keyframes = null;
    if (t.stss) {
      const n = u32At(buf, t.stss.contentStart + 4);
      checkTableBounds(t.stss, 8, 4, n, "stss", MAX_TABLE_ROWS);
      keyframes = [];
      for (let i = 0; i < n; i++) keyframes.push(u32At(buf, t.stss.contentStart + 8 + i * 4) - 1);
    }
    const stscCount = u32At(buf, t.stsc.contentStart + 4);
    checkTableBounds(t.stsc, 8, 12, stscCount, "stsc", MAX_TABLE_ROWS);
    const stscEntries = [];
    for (let i = 0; i < stscCount; i++) {
      const off = t.stsc.contentStart + 8 + i * 12;
      stscEntries.push({ firstChunk: u32At(buf, off), samplesPerChunk: u32At(buf, off + 4) });
    }
    const uniformSize = u32At(buf, t.stsz.contentStart + 4);
    const sampleCount = u32At(buf, t.stsz.contentStart + 8);
    if (!sampleCount) return null;
    let sampleSizes = null;
    if (uniformSize === 0) {
      checkTableBounds(t.stsz, 12, 4, sampleCount, "stsz", MAX_SAMPLE_COUNT);
      sampleSizes = new Uint32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) sampleSizes[i] = u32At(buf, t.stsz.contentStart + 12 + i * 4);
    } else if (sampleCount > MAX_SAMPLE_COUNT) {
      throw new Error("stsz 样本数量超过安全上限");
    }
    const chunkBox = t.co64 || t.stco;
    const chunkCount = u32At(buf, chunkBox.contentStart + 4);
    checkTableBounds(chunkBox, 8, t.co64 ? 8 : 4, chunkCount, t.co64 ? "co64" : "stco", MAX_SAMPLE_COUNT);
    const chunkOffsets = new Float64Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      const off = chunkBox.contentStart + 8 + i * (t.co64 ? 8 : 4);
      chunkOffsets[i] = t.co64 ? u64At(buf, off) : u32At(buf, off);
    }
    const pts = new Float64Array(sampleCount);
    let acc = 0, idx = 0;
    for (const { count, delta } of sttsPairs) {
      for (let k = 0; k < count && idx < sampleCount; k++, idx++) {
        pts[idx] = acc;
        acc += delta;
      }
    }
    return {
      timescale,
      codec: codecInfo.codec,
      description: codecInfo.description,
      width: codecInfo.width,
      height: codecInfo.height,
      sampleCount,
      pts,
      keyframes,
      sampleSizes,
      uniformSize,
      stscEntries,
      chunkCount,
      chunkOffsets
    };
  }
  function sampleSize(track, i) {
    return track.sampleSizes ? track.sampleSizes[i] : track.uniformSize;
  }
  function sampleFileOffset(track, i) {
    if (i < 0 || i >= track.sampleCount) return -1;
    const { stscEntries, chunkOffsets, chunkCount } = track;
    let covered = 0;
    for (let e = 0; e < stscEntries.length; e++) {
      const { firstChunk, samplesPerChunk } = stscEntries[e];
      if (samplesPerChunk <= 0) return -1;
      const nextFirst = e + 1 < stscEntries.length ? stscEntries[e + 1].firstChunk : chunkCount + 1;
      const chunkSpan = nextFirst - firstChunk;
      if (chunkSpan <= 0) return -1;
      const samplesInEntry = chunkSpan * samplesPerChunk;
      if (i < covered + samplesInEntry) {
        const local = i - covered;
        const chunkIdx = firstChunk - 1 + Math.floor(local / samplesPerChunk);
        if (chunkIdx < 0 || chunkIdx >= chunkCount) return -1;
        const idxInChunk = local % samplesPerChunk;
        let off = chunkOffsets[chunkIdx];
        for (let k = i - idxInChunk; k < i; k++) off += sampleSize(track, k);
        return off;
      }
      covered += samplesInEntry;
    }
    return -1;
  }
  function pickKeyframeIndex(track, atSeconds) {
    const limit = atSeconds * track.timescale;
    if (track.keyframes && track.keyframes.length) {
      let target2 = track.keyframes[0];
      for (const k of track.keyframes) {
        if (track.pts[k] <= limit) target2 = k;
        else break;
      }
      return target2;
    }
    let target = 0;
    for (let i = 0; i < track.sampleCount && track.pts[i] <= limit; i++) target = i;
    return target;
  }
  async function locateKeyframeInMp4(file, atSeconds = 2) {
    if (!file || typeof file.slice !== "function" || !file.size) throw new Error("无效的文件对象");
    if (file.size < 16) throw new Error("文件过小，不是有效 MP4");
    const headLen = Math.min(file.size, 256 * 1024);
    const head = new Uint8Array(await file.slice(0, headLen).arrayBuffer());
    let moov = null;
    for (const b of scanTopBoxHeaders(head, 0, head.length)) {
      if (b.type === "moov") {
        if (!Number.isSafeInteger(b.size) || b.size < b.headerSize || b.size > MAX_MOOV_BYTES || b.start + b.size > file.size) {
          throw new Error("moov box 大小异常或超过 64MB 安全上限");
        }
        const moovBuf = await file.slice(b.start, b.start + b.size).arrayBuffer();
        if (moovBuf.byteLength !== b.size) throw new Error("moov box 数据读取不完整");
        moov = new Uint8Array(moovBuf);
        break;
      }
      if (b.type === "mdat") break;
    }
    if (!moov) moov = await readMoovFromTail(file);
    if (!moov || !moov.length) throw new Error("未找到有效的 moov box（可能文件损坏、超出尾部扫描窗口或超过大小上限）");
    const track = parseMoovVideoTrack(moov);
    if (!track) throw new Error("未找到视频轨（可能不是标准 MP4）");
    if (track.unsupported) throw new Error(track.unsupported);
    const keyframeIndex = pickKeyframeIndex(track, atSeconds);
    const offset = sampleFileOffset(track, keyframeIndex);
    const size = sampleSize(track, keyframeIndex);
    if (offset < 0 || size <= 0 || offset + size > file.size) throw new Error("关键帧样本定位失败（样本表异常）");
    const sampleBuffer = await file.slice(offset, offset + size).arrayBuffer();
    return {
      codec: track.codec,
      description: track.description,
      width: track.width,
      height: track.height,
      timestampUs: Math.round(track.pts[keyframeIndex] / track.timescale * 1e6),
      keyframeIndex,
      keyframeSec: track.pts[keyframeIndex] / track.timescale,
      sampleBuffer
    };
  }
  async function readMoovFromTail(file) {
    const tailLen = Math.min(file.size, 16 * 1024 * 1024);
    const tailStart = file.size - tailLen;
    const tail = new Uint8Array(await file.slice(tailStart, file.size).arrayBuffer());
    const isMoov = (i) => tail[i] === 109 && tail[i + 1] === 111 && tail[i + 2] === 111 && tail[i + 3] === 118;
    let looseTries = 0;
    for (const strict of [true, false]) {
      for (let i = tail.length - 4; i >= 4; i--) {
        if (!isMoov(i)) continue;
        const size32 = u32At(tail, i - 4);
        const isLarge = size32 === 1;
        if (isLarge && i + 12 > tail.length) continue;
        const moovSize = isLarge ? u64At(tail, i + 4) : size32;
        const headerSize = isLarge ? 16 : 8;
        if (!Number.isSafeInteger(moovSize) || moovSize < headerSize || moovSize > MAX_MOOV_BYTES) continue;
        const boxStart = tailStart + i - 4;
        if (boxStart < tailStart || boxStart + moovSize > file.size) continue;
        if (strict && boxStart + moovSize !== file.size) continue;
        if (!strict) {
          if (moovSize > 16 * 1024 * 1024 || looseTries >= 5) continue;
          looseTries++;
        }
        try {
          const candBuf = await file.slice(boxStart, boxStart + moovSize).arrayBuffer();
          if (candBuf.byteLength !== moovSize) continue;
          const cand = new Uint8Array(candBuf);
          if (parseMoovVideoTrack(cand)) return cand;
        } catch {
          continue;
        }
      }
    }
    return null;
  }

  // src/content/core/webcodecsFrame.js
  async function captureFrameWithWebCodecs(file, atSeconds = 2, timeoutMs = 15e3, ratio = "4:3") {
    if (typeof window === "undefined" || !("VideoDecoder" in window) || !("EncodedVideoChunk" in window)) {
      throw new Error("浏览器不支持 WebCodecs");
    }
    if (typeof OffscreenCanvas === "undefined") {
      throw new Error("浏览器不支持 OffscreenCanvas");
    }
    const info = await locateKeyframeInMp4(file, atSeconds);
    const config = { codec: info.codec, description: info.description, optimizeForLatency: true };
    if (info.width) config.codedWidth = info.width;
    if (info.height) config.codedHeight = info.height;
    let support;
    try {
      support = await VideoDecoder.isConfigSupported(config);
    } catch (e) {
      throw new Error(`解码配置无法识别(${info.codec}): ${e.message}`);
    }
    if (!support || !support.supported) {
      throw new Error(`浏览器不支持该视频编码(${info.codec})`);
    }
    const frame = await decodeOneFrame(config, info.sampleBuffer, info.timestampUs, timeoutMs);
    try {
      return await drawFrameToJpeg(frame, ratio);
    } finally {
      frame.close();
    }
  }
  function decodeOneFrame(config, data, timestampUs, timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let decoder = null;
      const closeDecoder = () => {
        try {
          if (decoder && decoder.state !== "closed") decoder.close();
        } catch (e) {
        }
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        closeDecoder();
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error("WebCodecs 解码超时")), timeoutMs);
      try {
        decoder = new VideoDecoder({
          output: (frame) => {
            if (settled) {
              frame.close();
              return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(frame);
            setTimeout(() => {
              try {
                decoder.close();
              } catch (e) {
              }
            }, 0);
          },
          error: (e) => {
            fail(new Error(`解码失败: ${e && e.message || e}`));
          }
        });
        decoder.configure(config);
        decoder.decode(new EncodedVideoChunk({ type: "key", timestamp: timestampUs, data }));
        decoder.flush().then(() => {
          if (!settled) fail(new Error("解码结束但未产出任何视频帧"));
        }).catch((e) => {
          if (!settled) fail(new Error(`flush 失败: ${e && e.message || e}`));
        });
      } catch (e) {
        fail(new Error(`解码启动失败: ${e.message}`));
      }
    });
  }
  async function drawFrameToJpeg(frame, ratio = "4:3") {
    const vw = frame.displayWidth || frame.codedWidth;
    const vh = frame.displayHeight || frame.codedHeight;
    if (!vw || !vh) throw new Error("解码帧尺寸无效");
    const targetRatio = ratio === "16:9" ? 16 / 9 : 4 / 3;
    const videoRatio = vw / vh;
    let sx, sy, sw, sh;
    if (videoRatio > targetRatio) {
      sh = vh;
      sw = vh * targetRatio;
      sx = (vw - sw) / 2;
      sy = 0;
    } else {
      sw = vw;
      sh = vw / targetRatio;
      sx = 0;
      sy = (vh - sh) / 2;
    }
    const canvas = new OffscreenCanvas(Math.round(sw), Math.round(sh));
    const ctx = canvas.getContext("2d");
    ctx.drawImage(frame, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
    if (!blob) throw new Error("JPEG 编码失败");
    return blob;
  }

  // src/content/steps/cover.js
  async function captureFrameFromFile(file, ratio = "4:3") {
    return new Promise((resolve, reject) => {
      const video = document.createElement("video");
      video.src = URL.createObjectURL(file);
      video.muted = true;
      video.preload = "auto";
      let gotMetadata = false;
      let seekStarted = false;
      let done = false;
      let timer = null;
      const fail = (msg) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        URL.revokeObjectURL(video.src);
        reject(new Error(msg));
      };
      const succeed = (blob) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        URL.revokeObjectURL(video.src);
        resolve(blob);
      };
      video.addEventListener("loadedmetadata", () => {
        gotMetadata = true;
      });
      video.addEventListener("loadeddata", () => {
        const seekTime = Math.min(2, video.duration / 2);
        video.currentTime = seekTime;
        seekStarted = true;
      });
      video.addEventListener("seeked", () => {
        const vw = video.videoWidth || 1280;
        const vh = video.videoHeight || 720;
        const targetRatio = ratio === "16:9" ? 16 / 9 : 4 / 3;
        const videoRatio = vw / vh;
        let sx, sy, sw, sh;
        if (videoRatio > targetRatio) {
          sh = vh;
          sw = vh * targetRatio;
          sx = (vw - sw) / 2;
          sy = 0;
        } else {
          sw = vw;
          sh = vw / targetRatio;
          sx = 0;
          sy = (vh - sh) / 2;
        }
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(sw);
        canvas.height = Math.round(sh);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => {
          if (blob) succeed(blob);
          else fail("截帧失败");
        }, "image/jpeg", 0.9);
      });
      video.addEventListener("error", () => {
        const code = video.error ? video.error.code : "?";
        const reasons = {
          1: "解码失败（编码可能不受浏览器支持，如 H.265/HEVC）",
          2: "网络错误",
          3: "解码被中止",
          4: "格式不支持"
        };
        fail(`视频加载失败: ${reasons[code] || "错误码 " + code}`);
      });
      video.addEventListener("abort", () => fail("视频加载被中止"));
      timer = setTimeout(() => {
        const phase = document.hidden ? "页面不可见（电脑黑屏或窗口最小化），浏览器挂起视频解码" : !gotMetadata ? "未能获取视频元数据，编码不受浏览器支持或文件损坏" : seekStarted ? "视频已加载但 seek/解码卡住，可能文件不完整或编码异常" : "已获取元数据但视频数据加载卡住，大文件或 moov 元数据在文件末尾";
        fail(`截帧超时: ${phase}`);
      }, TIMEOUTS.frameCapture);
    });
  }
  async function captureFrameSmart(file, onLog, ratio = "4:3") {
    const hasWebCodecs = typeof window !== "undefined" && "VideoDecoder" in window && "EncodedVideoChunk" in window && typeof OffscreenCanvas !== "undefined";
    if (hasWebCodecs) {
      try {
        const blob = await captureFrameWithWebCodecs(file, 2, 15e3, ratio);
        onLog(`（截帧方式: WebCodecs 解码，比例 ${ratio}）`);
        return blob;
      } catch (err) {
        onLog(`提示: WebCodecs 截帧不可用(${err.message})，回退 video 元素方案`);
        if (/HEVC|hev1|hvc1|H\.265/i.test(err.message || "")) {
          onLog("提示: 检测到 H.265/HEVC 编码——若 video 回退也不可用，建议切换 CDP 模式（Node ffmpeg 原生支持 HEVC）");
        }
      }
    } else {
      onLog("提示: 当前浏览器不支持 WebCodecs，使用 video 元素截帧");
    }
    if (document.hidden) {
      throw new Error("页面不可见且 WebCodecs 截帧不可用（浏览器挂起 video 元素解码）");
    }
    return captureFrameFromFile(file, ratio);
  }
  function setFileToInput(input, file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "files").set;
    if (nativeSetter) {
      nativeSetter.call(input, dt.files);
    } else {
      input.files = dt.files;
    }
    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  }
  function waitForCoverUploaded(timeout = TIMEOUTS.coverUploaded, signal) {
    const getRoot = () => findCoverDialog() || document;
    const isDone = () => {
      const root = getRoot();
      const uploading = Array.from(root.querySelectorAll("*")).some((el) => {
        const t = el.textContent || "";
        return t.length < 30 && (t.includes("上传中") || /上传\s*\d+%/.test(t));
      });
      if (uploading) return false;
      const imgs = root.querySelectorAll("img");
      for (const img of imgs) {
        const src = img.getAttribute("src") || "";
        if (/^(blob:|data:)/.test(src) && img.complete && img.naturalWidth > 50 && img.naturalHeight > 50) return true;
      }
      for (const img of imgs) {
        const src = img.getAttribute("src") || "";
        if (/^https?:/.test(src) && img.complete && img.naturalWidth > 50 && img.naturalHeight > 50) return true;
      }
      return false;
    };
    if (isDone()) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        obs.disconnect();
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(val);
      };
      const onAbort = () => finish(false);
      const obs = new MutationObserver(() => {
        if (isDone()) finish(true);
      });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "class", "style"] });
      timer = setTimeout(() => finish(false), timeout);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  async function confirmCoverDialog(onLog) {
    const dialog = findCoverDialog();
    if (!dialog) {
      onLog("警告: 未检测到封面弹窗，将按全页面范围查找「完成」按钮");
    }
    const findConfirm = () => {
      const dlg = findCoverDialog();
      const root = dlg || document;
      for (const lbl of BUTTON_LABELS.coverConfirm) {
        const b = findButtonInScope(lbl, root);
        if (b) return b;
      }
      const footer = (dlg || document).querySelector(SELECTORS.coverDialogFooter);
      if (footer) {
        const btns = Array.from(footer.querySelectorAll('button, [role="button"], [class*="button"], [class*="btn"]')).filter((b) => (b.textContent || "").trim().length > 0);
        const primary = btns.find((b) => /primary|submit|confirm|main/i.test((b.className || "").toString()));
        const pick = primary || btns[btns.length - 1];
        if (pick) return toClickable(pick);
      }
      return null;
    };
    const isBtnEnabled = (btn2) => {
      if (btn2.disabled) return false;
      if (btn2.getAttribute("aria-disabled") === "true") return false;
      if (btn2.classList.contains("is-disabled") || btn2.classList.contains("disabled")) return false;
      const parent = btn2.closest('[class*="disabled"]');
      if (parent && parent.contains(btn2)) return false;
      return true;
    };
    const isDialogGone = (el) => {
      if (!el || !document.body.contains(el)) return true;
      const style = el.style;
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return true;
      const computed = window.getComputedStyle(el);
      if (computed.display === "none" || computed.visibility === "hidden") return true;
      return false;
    };
    const isEditorHeadGone = () => {
      for (const h of document.querySelectorAll(SELECTORS.coverEditorHead)) {
        const rect = h.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return false;
      }
      return true;
    };
    const isCoverDialogClosed = () => {
      const cur = findCoverDialog();
      if (!cur) return true;
      return isDialogGone(cur) || isEditorHeadGone();
    };
    let btn = await waitFor(findConfirm, TIMEOUTS.coverConfirmBtn);
    if (!btn) {
      onLog("提示: 未找到完成按钮");
      const footer = document.querySelector(SELECTORS.coverDialogFooter);
      onLog(`封面弹窗按钮区: ${footer ? footer.outerHTML.slice(0, 300).replace(/\s+/g, " ") : "(未找到 footer)"}`);
      throw new Error("未找到封面「完成」按钮（已中止该视频，请手动设置封面）");
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) {
        if (isCoverDialogClosed()) {
          onLog("封面弹窗已关闭");
          await sleep(500);
          return;
        }
        btn = await waitFor(findConfirm, 5e3) || btn;
      }
      const enabled = await waitFor(() => isBtnEnabled(btn) ? btn : null, TIMEOUTS.coverConfirmEnabled, 500);
      if (!enabled) {
        onLog(`警告: 「完成」按钮 ${TIMEOUTS.coverConfirmEnabled / 1e3}s 后仍为禁用状态，强制点击`);
      }
      onLog(attempt === 1 ? "已点击「完成」，等待弹窗关闭..." : `弹窗未关闭，第 ${attempt} 次点击「完成」...`);
      dispatchClickSequence(btn);
      const closed = await waitFor(isCoverDialogClosed, 5e3, 250);
      if (closed) {
        onLog("封面弹窗已关闭");
        await sleep(500);
        return;
      }
      if ((document.body.innerText || "").includes("未修改")) {
        const syncBtn = findButtonInScope("确认同步", document);
        if (syncBtn) {
          onLog("检测到「封面未修改」确认提示，点击「确认同步」完成封面");
          dispatchClickSequence(syncBtn);
          const closedAfterSync = await waitFor(isCoverDialogClosed, 5e3, 250);
          if (closedAfterSync) {
            onLog("封面弹窗已关闭");
            await sleep(500);
            return;
          }
        }
      }
    }
    throw new Error("封面「完成」按钮点击后弹窗未关闭（已中止该视频，请手动设置封面）");
  }
  async function stepSetCover(file, onLog, opts = {}) {
    onLog("设置封面...");
    let coverBtn = null;
    for (const label of BUTTON_LABELS.coverEntry) {
      coverBtn = findButtonByText(label);
      if (coverBtn) {
        onLog(`找到封面入口按钮: 「${label}」`);
        break;
      }
    }
    if (!coverBtn) {
      onLog("尝试通过页面结构定位封面区域...");
      for (const el of document.querySelectorAll("*")) {
        const directText = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim();
        if (!BUTTON_LABELS.coverFallbackEntry.includes(directText)) continue;
        const parent = el.closest(".el-form-item") || el.parentElement;
        if (!parent) break;
        coverBtn = parent.querySelector('[style*="cursor: pointer"], [class*="cover"], [class*="btn"]');
        if (coverBtn) break;
        for (const item of parent.querySelectorAll("*")) {
          if (item.textContent.includes("封面") || item.textContent.includes("添加主封面") || item.textContent.includes("添加封面")) {
            coverBtn = item;
            break;
          }
        }
        break;
      }
    }
    if (!coverBtn) {
      throw new Error("未找到封面入口按钮（已中止该视频，请手动设置封面）");
    }
    const rect = coverBtn.getBoundingClientRect();
    coverBtn.dispatchEvent(new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2
    }));
    onLog("已点击封面入口，等待弹窗...");
    const waitForDialog = (timeout) => new Promise((resolve) => {
      const check = () => findCoverDialog();
      const existing = check();
      if (existing) return resolve(existing);
      let settled = false;
      let timer = null;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        obs.disconnect();
        resolve(val);
      };
      const obs = new MutationObserver(() => {
        const d = check();
        if (d) finish(d);
      });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class"] });
      timer = setTimeout(() => finish(null), timeout);
    });
    let dialog = await waitForDialog(TIMEOUTS.coverDialogFirst);
    if (!dialog) {
      onLog("封面弹窗未出现，重试(2/3)...");
      coverBtn.dispatchEvent(new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2
      }));
      dialog = await waitForDialog(TIMEOUTS.coverDialogRetry1);
    }
    if (!dialog) {
      onLog("封面弹窗仍未出现，重试(3/3)...");
      coverBtn.dispatchEvent(new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2
      }));
      dialog = await waitForDialog(TIMEOUTS.coverDialogRetry2);
    }
    if (!dialog) {
      throw new Error("封面弹窗三次尝试后仍未出现（已中止该视频，请手动设置封面）");
    }
    onLog("封面弹窗已打开");
    let frameBlob;
    try {
      frameBlob = await captureFrameSmart(file, onLog, "4:3");
      onLog("视频截帧成功（4:3）");
    } catch (err) {
      if (document.hidden || opts && opts.allowSystemFallback) {
        onLog(`⚠️ 截帧失败（${err.message}），尝试改用系统推荐封面`);
        const ok = await useRecommendedCover(onLog);
        if (!ok) throw new Error("截帧失败且系统推荐封面降级也未成功，已中止该视频");
        return;
      }
      throw new Error(`封面截帧失败: ${err.message}（已中止该视频，请手动设置封面）`);
    }
    const coverFile = new File([frameBlob], "cover.jpg", { type: "image/jpeg" });
    onLog(`封面文件: ${coverFile.name}, ${(coverFile.size / 1024).toFixed(0)}KB`);
    const findCoverInput = () => {
      const root = findCoverDialog() || document;
      const allInputs = Array.from(root.querySelectorAll('input[type="file"]')).filter((inp) => !isToolbarInput(inp));
      const byAccept = allInputs.find((inp) => (inp.getAttribute("accept") || "").toLowerCase().includes("image"));
      if (byAccept) return byAccept;
      return allInputs.length ? allInputs[0] : null;
    };
    const coverInput = await waitFor(findCoverInput, 8e3);
    if (!coverInput) {
      throw new Error("未找到封面 input（已中止该视频，请手动设置封面）");
    }
    onLog(`找到封面 input: accept="${coverInput.getAttribute("accept") || "(无 accept)"}"`);
    setFileToInput(coverInput, coverFile);
    onLog("已设置封面文件，等待上传完成...");
    const imageInputsNow = () => {
      const root = findCoverDialog() || document;
      return Array.from(root.querySelectorAll('input[type="file"]')).filter((inp) => !isToolbarInput(inp) && (inp.getAttribute("accept") || "").toLowerCase().includes("image"));
    };
    const is169Input = (inp) => {
      let node = inp;
      for (let up = 0; up < 8 && node; up++) {
        const cls = (node.className || "").toString();
        if (/16_9|16-9/.test(cls)) return true;
        const txt = (node.textContent || "").replace(/\s+/g, "");
        if (txt.length < 60 && txt.includes("16:9")) return true;
        node = node.parentElement;
      }
      return false;
    };
    const others = imageInputsNow().filter((inp) => inp !== coverInput);
    if (others.length) {
      onLog(`检测到 ${others.length + 1} 个封面比例入口，按各自比例生成并注入...`);
      let cover169File = coverFile;
      try {
        const blob169 = await captureFrameSmart(file, onLog, "16:9");
        cover169File = new File([blob169], "cover-169.jpg", { type: "image/jpeg" });
      } catch (err) {
        onLog(`提示: 16:9 独立裁图失败（${err.message}），暂以 4:3 图兜底并依赖未修改提示处理`);
      }
      for (const inp of others) {
        setFileToInput(inp, is169Input(inp) ? cover169File : coverFile);
        await sleep(300);
      }
      onLog("双比例封面注入完成");
    } else {
      onLog("提示: 只找到 1 个封面入口，若提交报缺 16:9 封面请手动补一张");
    }
    const uploaded = await waitForCoverUploaded();
    if (uploaded) {
      onLog("封面上传完成，预览图已显示");
    } else {
      onLog(`警告: ${TIMEOUTS.coverUploaded / 1e3}s 内未确认封面上传完成，再宽限 ${TIMEOUTS.coverGrace / 1e3}s...`);
      await sleep(TIMEOUTS.coverGrace);
      const currentDialog = findCoverDialog();
      const root = currentDialog || document;
      const pickPreview = () => {
        const imgs = root.querySelectorAll("img");
        const loaded = (img) => img.complete && img.naturalWidth > 50 && img.naturalHeight > 50;
        for (const img of imgs) {
          const src = img.getAttribute("src") || "";
          if (/^(blob:|data:)/.test(src) && loaded(img)) return img;
        }
        if (currentDialog) {
          for (const img of imgs) {
            const src = img.getAttribute("src") || "";
            if (/^https?:/.test(src) && loaded(img)) return img;
          }
        }
        return null;
      };
      if (!pickPreview()) {
        throw new Error("封面上传未确认完成（已中止该视频，请手动检查封面）");
      }
      onLog("检测到封面预览");
    }
    await confirmCoverDialog(onLog);
  }
  async function useRecommendedCover(onLog) {
    const scope = findCoverDialog() || document;
    const recommendLabels = ["智能生成", "智能封面", "推荐封面", "AI生成", "AI 生成", "系统推荐", "一键生成", "智能推荐"];
    const findEntry = () => {
      for (const lbl of recommendLabels) {
        const b = findButtonInScope(lbl, scope);
        if (b) return b;
      }
      return null;
    };
    const btn = await waitFor(findEntry, 5e3, 500);
    if (!btn) {
      onLog("警告: 未找到智能推荐封面入口，跳过封面设置（由B站自动生成封面）");
      tryCloseCoverDialog(onLog);
      return false;
    }
    onLog(`找到推荐封面入口: 「${recommendLabels.find((l) => findButtonInScope(l, scope))}」`);
    const r = btn.getBoundingClientRect();
    btn.dispatchEvent(new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2
    }));
    onLog("已点击推荐封面，等待生成...");
    await sleep(3e3);
    try {
      await confirmCoverDialog(onLog);
      return true;
    } catch (err) {
      onLog(`警告: 推荐封面确认失败(${err.message})，跳过封面设置`);
      tryCloseCoverDialog(onLog);
      return false;
    }
  }
  function tryCloseCoverDialog(onLog) {
    try {
      const close = document.querySelector(
        '.cover-editor-head-close, .bcc-dialog__header [class*="close"], [class*="dialog"] [class*="close"], [class*="close-btn"]'
      );
      if (close) {
        const r = close.getBoundingClientRect();
        close.dispatchEvent(new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: r.left + r.width / 2,
          clientY: r.top + r.height / 2
        }));
        onLog("已关闭封面弹窗（跳过封面）");
      } else {
        onLog("提示: 未找到封面弹窗关闭按钮，弹窗将保留");
      }
    } catch (e) {
      onLog("提示: 关闭封面弹窗失败");
    }
  }

  // src/content/steps/submit.js
  var isDisabled = (btn) => {
    if (!btn) return true;
    if (btn.disabled) return true;
    if (btn.getAttribute("aria-disabled") === "true") return true;
    const cls = btn.className || "";
    return typeof cls === "string" && /disabled/.test(cls);
  };
  function checkSubmitEvidence() {
    const txt = typeof document !== "undefined" && document.body && document.body.innerText || "";
    if (/等待视频上传.{0,8}自动提交/.test(txt.replace(/\s+/g, ""))) return { how: "waitAuto" };
    if (typeof location !== "undefined" && location.href && location.href.indexOf("/platform/upload/video/frame") < 0) {
      return { how: "urlChanged" };
    }
    if (/投稿成功|投递成功|投稿完成|投递完成|稿件已提交|提交成功/.test(txt)) return { how: "successText" };
    if (/投稿中|正在提交/.test(txt)) return { how: "submittingText" };
    return null;
  }
  function findVisibleMessageBox() {
    if (typeof document === "undefined") return null;
    for (const el of document.querySelectorAll(SELECTORS.messageBox)) {
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      if (r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden") return el;
    }
    return null;
  }
  async function stepSubmit(onLog) {
    onLog("准备提交稿件...");
    const MAX_WAIT = TIMEOUTS.submitWait;
    const submitBtn = await waitFor(() => {
      const btn = findButtonByText(BUTTON_LABELS.submit);
      if (!btn || isDisabled(btn)) return null;
      return btn;
    }, MAX_WAIT, 1e3);
    if (!submitBtn) {
      const exists = findButtonByText(BUTTON_LABELS.submit);
      if (exists) {
        throw new Error(`「立即投稿」按钮 ${MAX_WAIT / 1e3}s 内始终禁用（上传/封面或必填项未完成），已中止该视频投稿`);
      }
      throw new Error("未找到「立即投稿」按钮，已中止该视频投稿");
    }
    submitBtn.click();
    onLog("已点击「立即投稿」，等待提交生效信号...");
    const confirmed = await waitFor(() => {
      const ev = checkSubmitEvidence();
      return ev ? ev : null;
    }, TIMEOUTS.submitVerify, 500);
    if (confirmed) {
      onLog(`投稿请求已被受理（确认信号: ${confirmed.how}）`);
      return;
    }
    if (findVisibleMessageBox()) {
      throw new Error("出现二次确认弹窗，需人工确认，本次不视为自动投稿成功（未自动重试）");
    }
    throw new Error("点击「立即投稿」后未拿到明确提交信号，已停止自动重试以防重复投稿，请人工核对页面状态");
  }

  // src/content/steps/safety.js
  var norm = (s) => (s || "").replace(/\s+/g, "");
  function findButtonByLabels(labels) {
    const all = document.querySelectorAll('button, .bcc-button, [class*="btn"], [role="button"]');
    for (const el of all) {
      const t = norm(el.textContent);
      if (t.length > 8 || !labels.some((l) => t === l || t.includes(l))) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return el;
    }
    return null;
  }
  async function dismissDraftRecoveryPrompt(onLog = () => {
  }) {
    for (let round = 0; round < 3; round++) {
      const text = norm(document.body && document.body.innerText);
      if (text.indexOf("未提交的视频") < 0) {
        if (round > 0) return true;
        await sleep(600);
        continue;
      }
      const btn = findButtonByLabels(["不用了", "放弃", "不恢复"]);
      if (!btn) return false;
      onLog("检测到本地草稿恢复提示，点击「不用了」从干净页面开始");
      btn.click();
      await sleep(800);
    }
    return norm(document.body && document.body.innerText).indexOf("未提交的视频") < 0;
  }
  function findVisibleCaptchaPanel() {
    const sels = '[class*="risk-captcha"]:not(body), [class*="geetest_panel"], [class*="captcha-container"], iframe[src*="captcha"]';
    for (const el of document.querySelectorAll(sels)) {
      const r = el.getBoundingClientRect();
      if (r.width > 100 && r.height > 100) return el;
    }
    return null;
  }
  async function waitRiskCaptchaIfPresent(onLog = () => {
  }) {
    if (!findVisibleCaptchaPanel()) return true;
    onLog("⚠️ 检测到 B站 风控验证码，请在投稿页面手动完成验证，程序会自动等待（最长 10 分钟）");
    const cleared = await waitFor(() => findVisibleCaptchaPanel() ? null : true, 6e5, 2e3);
    if (!cleared) throw new Error("等待人工完成风控验证码超时（10 分钟），已中止当前任务");
    onLog("风控验证码已通过，继续执行");
    await sleep(1500);
    return true;
  }

  // src/content/flow.js
  var activeBatchController = null;
  function stopActiveBatch() {
    if (activeBatchController) activeBatchController.abort();
  }
  function normalizeBatchOpts(opts) {
    if (opts && typeof opts.aborted === "boolean" && typeof opts.addEventListener === "function") {
      return { signal: opts };
    }
    return opts && typeof opts === "object" ? opts : {};
  }
  function throwIfAborted(signal) {
    if (signal && signal.aborted) throw new Error("已手动停止任务（取消信号生效）");
  }
  function findAddPartButton() {
    const labels = BUTTON_LABELS.addPart || [];
    for (const label of labels) {
      const btn = findButtonByText(label);
      if (btn) return btn;
    }
    return null;
  }
  function isVideoInput(inp) {
    if (!inp) return false;
    if (inp.closest && inp.closest("#bili-helper-panel")) return false;
    const accept = (inp.getAttribute("accept") || "").toLowerCase();
    return VIDEO_EXTENSIONS.some((ext) => accept.includes(ext)) || accept.includes("video");
  }
  async function uploadAndSubmit(file, onLog, targetText, opts = {}) {
    const options = normalizeBatchOpts(opts);
    const signal = options.signal;
    const title = parseTitle(file.name);
    onLog(`视频: ${file.name}`);
    onLog(`解析标题: ${title}`);
    onLog("");
    let fileOnPage = false;
    try {
      throwIfAborted(signal);
      await dismissDraftRecoveryPrompt(onLog);
      throwIfAborted(signal);
      await runStep("stepUploadFile", stepUploadFile, file, onLog);
      fileOnPage = true;
      await runStep("stepWaitForForm", stepWaitForForm, onLog);
      await waitRiskCaptchaIfPresent(onLog);
      throwIfAborted(signal);
      await runStep("stepSetTitle", stepSetTitle, title, onLog);
      await runStep("stepSetDeclaration", stepSetDeclaration, onLog);
      await runStep("stepSetVisibility", stepSetVisibility, onLog, targetText);
      await runStep("stepSetCover", stepSetCover, file, onLog, { allowSystemFallback: !!options.allowCoverFallback });
      await waitRiskCaptchaIfPresent(onLog);
      throwIfAborted(signal);
      if (options.draftOnly) {
        onLog("仅草稿模式：表单与封面已完成，跳过「立即投稿」（请人工核对后手动投稿）");
      } else {
        await runStep("stepSubmit", stepSubmit, onLog);
      }
    } catch (err) {
      if (fileOnPage && err && typeof err === "object") err.biliFileOnPage = true;
      throw err;
    }
    onLog("");
    onLog(`《${title}》${options.draftOnly ? "草稿准备完成（未自动点击投稿）" : "处理完成"}`);
    return { title, success: true, draftOnly: !!options.draftOnly };
  }
  async function batchUpload(files, onLog, targetText, opts) {
    const options = normalizeBatchOpts(opts);
    const list = Array.isArray(files) ? files : [];
    const total = list.length;
    if (targetText === "公开可见") {
      const ok = typeof window !== "undefined" && typeof window.confirm === "function" ? window.confirm(`本批次可见范围为「公开可见」（共 ${total} 个），确认公开发布吗？`) : false;
      if (!ok) {
        onLog("已取消「公开可见」确认，本批次未执行任何上传");
        const results2 = list.map((item) => ({
          name: item && item.name || "未知文件",
          ok: false,
          error: "用户取消公开可见确认"
        }));
        return { total, succeeded: 0, failed: total, failures: results2, results: results2 };
      }
    }
    const controller = new AbortController();
    const signal = controller.signal;
    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    activeBatchController = controller;
    onLog("提示: 投稿期间请保持本页面可见，最小化窗口会导致浏览器节流、提交可能卡住");
    if (options.draftOnly) onLog("当前模式：仅准备草稿（不自动点击「立即投稿」）");
    const results = [];
    let stopReason = "";
    try {
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const itemName = item && item.name || `第${i + 1}个文件`;
        if (signal.aborted) {
          stopReason = "已手动停止后续任务";
          break;
        }
        setCurrentStep({ name: `batchUpload-第${i + 1}个`, source: "" });
        onLog(`===== 第 ${i + 1}/${total} 个视频 =====`);
        let file = null;
        try {
          file = item && typeof item.load === "function" ? await item.load(signal) : item;
          throwIfAborted(signal);
          if (!file || !file.name) throw new Error("文件加载结果无效（缺少 name）");
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          recordError(err, { 批次: `第 ${i + 1}/${total} 个（下载）`, 文件: itemName });
          onLog(`第 ${i + 1} 个视频获取失败: ${msg}`);
          results.push({ name: itemName, ok: false, error: msg });
          if (signal.aborted) {
            stopReason = "已手动停止后续任务";
            break;
          }
          continue;
        }
        let fileOnPage = false;
        try {
          if (i === 0) {
            await uploadAndSubmit(file, onLog, targetText, {
              signal,
              draftOnly: options.draftOnly,
              allowCoverFallback: options.allowCoverFallback
            });
          } else {
            await dismissDraftRecoveryPrompt(onLog);
            throwIfAborted(signal);
            onLog("查找添加视频/分P按钮...");
            const addPartBtn = await waitFor(() => findAddPartButton(), 1e4, 500, signal);
            if (!addPartBtn) throw new Error(signal.aborted ? "已手动停止任务" : "未找到添加视频/分P按钮");
            throwIfAborted(signal);
            addPartBtn.click();
            onLog("已点击添加视频/分P，等待文件输入框...");
            try {
              await waitForElement(SELECTORS.bccUploadWrapper, 15e3, signal);
            } catch (err) {
            }
            throwIfAborted(signal);
            let fileInput = null;
            const wrapperInputs = document.querySelectorAll(SELECTORS.bccUploadWrapper);
            for (const inp of wrapperInputs) {
              if (isVideoInput(inp)) {
                fileInput = inp;
                break;
              }
            }
            if (!fileInput) {
              const allInputs = document.querySelectorAll('input[type="file"]');
              for (const inp of allInputs) {
                if (isVideoInput(inp)) {
                  fileInput = inp;
                  break;
                }
              }
            }
            if (!fileInput) throw new Error("未找到视频文件输入框");
            onLog(`找到视频输入框 (display=${window.getComputedStyle(fileInput).display})`);
            const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "files").set;
            const dt = new DataTransfer();
            dt.items.add(file);
            if (nativeSetter) nativeSetter.call(fileInput, dt.files);
            else fileInput.files = dt.files;
            fileInput.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
            fileInput.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
            fileOnPage = true;
            onLog("文件已设置，等待视频卡片出现...");
            const titleKeyword = file.name.replace(/\.[^./\\]+$/, "");
            await waitForElementByText(titleKeyword, TIMEOUTS.waitForFormEditor, signal);
            throwIfAborted(signal);
            onLog("视频卡片已出现在队列中");
            if (!await sleep(TIMEOUTS.afterCardAppear, signal)) throw new Error("已手动停止任务");
            onLog("点击视频卡片...");
            const bestEl = findCardByText(titleKeyword, { maxTextLen: 200, minWidth: 100, minHeight: 30 });
            if (!bestEl) throw new Error(`未能点击视频卡片: ${titleKeyword}`);
            const clickable = toClickable(bestEl);
            if (clickable && clickable !== bestEl) {
              onLog(`找到可点击父元素: ${clickable.tagName}`);
              const rect = clickable.getBoundingClientRect();
              clickable.dispatchEvent(new MouseEvent("click", {
                bubbles: true,
                cancelable: true,
                view: window,
                clientX: rect.left + rect.width / 2,
                clientY: rect.top + rect.height / 2
              }));
            } else {
              bestEl.click();
            }
            onLog("等待编辑页面加载...");
            await waitForElement(SELECTORS.titleAny.slice(0, 2), TIMEOUTS.waitForFormEditor, signal);
            throwIfAborted(signal);
            await sleep(TIMEOUTS.afterFormLoad, signal);
            throwIfAborted(signal);
            onLog("已进入编辑页面");
            await runStep("stepWaitForForm", stepWaitForForm, onLog);
            await waitRiskCaptchaIfPresent(onLog);
            await runStep("stepSetDeclaration", stepSetDeclaration, onLog);
            await runStep("stepSetVisibility", stepSetVisibility, onLog, targetText);
            await runStep("stepSetCover", stepSetCover, file, onLog, { allowSystemFallback: !!options.allowCoverFallback });
            await waitRiskCaptchaIfPresent(onLog);
            throwIfAborted(signal);
            if (options.draftOnly) {
              onLog("仅草稿模式：表单与封面已完成，跳过「立即投稿」");
            } else {
              await runStep("stepSubmit", stepSubmit, onLog);
            }
            onLog("");
            onLog(`第 ${i + 1} 个视频${options.draftOnly ? "草稿准备完成" : "处理完成"}`);
          }
          results.push({ name: file.name, ok: true });
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          fileOnPage = fileOnPage || !!(err && err.biliFileOnPage);
          recordError(err, { 批次: `第 ${i + 1}/${total} 个`, 文件: file.name });
          onLog(`第 ${i + 1} 个视频失败: ${msg}`);
          results.push({ name: file.name, ok: false, error: msg });
          if (signal.aborted) {
            stopReason = "已手动停止后续任务";
            break;
          }
          if (fileOnPage) {
            stopReason = `第 ${i + 1} 个文件已进入页面队列后失败，为防止后续稿件串稿已中止本批次（请人工清理页面残留任务）`;
            onLog(`⚠️ ${stopReason}`);
            break;
          }
        }
      }
    } finally {
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
      if (activeBatchController === controller) activeBatchController = null;
    }
    if (results.length < total) {
      const reason = stopReason || "已中止，未执行";
      for (let i = results.length; i < total; i++) {
        const item = list[i];
        const name = item && item.name || `第${i + 1}个文件`;
        results.push({ name, ok: false, aborted: true, error: reason });
      }
    }
    const succeeded = results.filter((r) => r.ok).length;
    const failed = total - succeeded;
    if (failed === 0) {
      onLog("===== 全部处理完成（全部成功） =====");
    } else {
      onLog(`===== 批量处理结束：成功 ${succeeded}/${total}，失败/未执行 ${failed}（详见上方错误与错误包） =====`);
    }
    return {
      total,
      succeeded,
      failed,
      failures: results.filter((r) => !r.ok),
      results
    };
  }

  // src/content/ui/panel.js
  var BUILD_TAG = "v8";
  var COPY_BTN_DEFAULT = "📋 复制错误包（粘贴给 AI）";
  var toBool = (v) => v === true || v === "true";
  function createPanel() {
    const panel = document.createElement("div");
    panel.id = "bili-helper-panel";
    panel.innerHTML = `
    <div class="bili-helper-header" id="bili-helper-header" title="按住标题栏可拖动面板">
      <span class="bili-helper-title">B站投稿助手 · ${BUILD_TAG}</span>
      <button class="bili-helper-minimize" id="bili-helper-min" title="最小化/展开">—</button>
    </div>
    <div class="bili-helper-body" id="bili-helper-body">
      <div class="bili-helper-section">
        <p class="bili-helper-desc">选择合并好的MP4文件，自动上传并提交到B站</p>
        <div class="bili-helper-setting-row">
          <span class="bili-helper-setting-label">可见范围</span>
          <select class="bili-helper-setting-select" id="bili-helper-visibility">
            <option value="公开可见">公开可见</option>
            <option value="仅自己可见" selected>仅自己可见</option>
            <option value="仅互关可见">仅互关可见</option>
          </select>
        </div>
        <label class="bili-helper-check-row">
          <input type="checkbox" id="bili-helper-draft-only" /> 只填好表单存草稿（不自动点投稿）
        </label>
        <label class="bili-helper-check-row">
          <input type="checkbox" id="bili-helper-cover-fallback" /> 截帧失败时允许用B站推荐封面兜底
        </label>
        <label class="bili-helper-file-btn">
          选择MP4文件
          <input type="file" id="bili-helper-files" multiple accept=".mp4" style="display:none" />
        </label>
      </div>
      <div id="bili-helper-file-list" style="display:none">
        <p class="bili-helper-file-count" id="bili-helper-count"></p>
        <div id="bili-helper-files-preview"></div>
        <button class="bili-helper-upload-btn" id="bili-helper-start">开始自动上传</button>
        <button class="bili-helper-stop-btn" id="bili-helper-stop" style="display:none">停止后续任务</button>
      </div>
      <div id="bili-helper-log" style="display:none">
        <button class="bili-helper-copy-btn" id="bili-helper-copy-report">${COPY_BTN_DEFAULT}</button>
        <span class="bili-helper-report-ts" id="bili-helper-report-ts"></span>
        <pre id="bili-helper-log-content"></pre>
      </div>
    </div>
  `;
    document.body.appendChild(panel);
    const visibilitySelect = document.getElementById("bili-helper-visibility");
    const draftOnlyCb = document.getElementById("bili-helper-draft-only");
    const coverFallbackCb = document.getElementById("bili-helper-cover-fallback");
    const startBtn = document.getElementById("bili-helper-start");
    const stopBtn = document.getElementById("bili-helper-stop");
    migrateLegacyLocalStorage(Object.values(STORAGE_KEYS)).then(async () => {
      const savedVisibility = getAllowedVisibility(await getStoredValue(STORAGE_KEYS.visibility, "仅自己可见"));
      visibilitySelect.value = savedVisibility;
      if (visibilitySelect.value !== savedVisibility) visibilitySelect.value = "仅自己可见";
      draftOnlyCb.checked = toBool(await getStoredValue(STORAGE_KEYS.draftOnly, false));
      coverFallbackCb.checked = toBool(await getStoredValue(STORAGE_KEYS.coverFallback, false));
    });
    visibilitySelect.addEventListener("change", (e) => {
      setStoredValue(STORAGE_KEYS.visibility, getAllowedVisibility(e.target.value));
    });
    draftOnlyCb.addEventListener("change", (e) => setStoredValue(STORAGE_KEYS.draftOnly, !!e.target.checked));
    coverFallbackCb.addEventListener("change", (e) => setStoredValue(STORAGE_KEYS.coverFallback, !!e.target.checked));
    const header = document.getElementById("bili-helper-header");
    header.addEventListener("pointerdown", (e) => {
      if (e.target && typeof e.target.closest === "function" && e.target.closest("button")) return;
      if (e.button !== void 0 && e.button !== 0) return;
      const rect = panel.getBoundingClientRect();
      const offsetX = e.clientX - rect.left;
      const offsetY = e.clientY - rect.top;
      let moved = false;
      const onMove = (ev) => {
        const dx = Math.abs(ev.clientX - e.clientX);
        const dy = Math.abs(ev.clientY - e.clientY);
        if (!moved && dx < 3 && dy < 3) return;
        moved = true;
        panel.style.right = "auto";
        const maxLeft = Math.max(0, (window.innerWidth || 1200) - rect.width);
        const maxTop = Math.max(0, (window.innerHeight || 800) - 48);
        const left = Math.min(maxLeft, Math.max(0, ev.clientX - offsetX));
        const top = Math.min(maxTop, Math.max(0, ev.clientY - offsetY));
        panel.style.left = `${left}px`;
        panel.style.top = `${top}px`;
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
    let minimized = false;
    document.getElementById("bili-helper-min").addEventListener("click", () => {
      minimized = !minimized;
      const body = document.getElementById("bili-helper-body");
      body.style.display = minimized ? "none" : "block";
      document.getElementById("bili-helper-min").textContent = minimized ? "+" : "—";
    });
    document.getElementById("bili-helper-copy-report").addEventListener("click", async () => {
      const btn = document.getElementById("bili-helper-copy-report");
      const reports = await loadErrorReports();
      if (!reports.length) {
        btn.textContent = "暂无错误报告";
        setTimeout(() => {
          btn.textContent = COPY_BTN_DEFAULT;
        }, 1500);
        return;
      }
      const md = formatReportMarkdown(reports[reports.length - 1]);
      try {
        await navigator.clipboard.writeText(md);
        btn.textContent = "✅ 已复制，粘贴给 AI 即可";
      } catch (e) {
        try {
          const ta = document.createElement("textarea");
          ta.value = md;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          const ok = document.execCommand("copy");
          document.body.removeChild(ta);
          btn.textContent = ok ? "✅ 已复制（兜底方式）" : "⚠️ 复制失败，请手动复制日志";
        } catch (e2) {
          btn.textContent = "⚠️ 复制失败";
        }
      }
      setTimeout(() => {
        btn.textContent = COPY_BTN_DEFAULT;
      }, 2500);
    });
    const updateReportTs = async () => {
      const tsEl = document.getElementById("bili-helper-report-ts");
      if (!tsEl) return;
      const reports = await loadErrorReports();
      const last = reports.length ? reports[reports.length - 1] : null;
      if (last && last.time) {
        tsEl.textContent = `最近错误: ${String(last.time).replace(/:\d{2}$/, "")}`;
        tsEl.title = last.time;
      } else {
        tsEl.textContent = "暂无错误记录";
      }
    };
    updateReportTs();
    stopBtn.addEventListener("click", () => {
      stopActiveBatch();
      stopBtn.disabled = true;
      stopBtn.textContent = "正在停止...";
      appendLogLine(document.getElementById("bili-helper-log-content"), "已请求停止后续任务（当前步骤将在安全检查点退出）");
    });
    const startClickHandler = async () => {
      const files = Array.from(document.getElementById("bili-helper-files").files);
      if (files.length === 0) return;
      logBuffer.length = 0;
      startBtn.disabled = true;
      startBtn.textContent = "上传中...";
      stopBtn.style.display = "block";
      stopBtn.disabled = false;
      stopBtn.textContent = "停止后续任务";
      const logDiv = document.getElementById("bili-helper-log");
      const logContent = document.getElementById("bili-helper-log-content");
      logDiv.style.display = "block";
      logContent.textContent = "";
      const onLog = (msg) => {
        appendLogLine(logContent, msg, MAX_LOG_BUFFER);
        logBuffer.push(msg);
        if (logBuffer.length > MAX_LOG_BUFFER) logBuffer.shift();
      };
      onLog(`B站投稿助手 ${BUILD_TAG}`);
      setIsUploading(true);
      try {
        const visText = getAllowedVisibility(visibilitySelect.value);
        const summary = await batchUpload(files, onLog, visText, {
          draftOnly: draftOnlyCb.checked,
          allowCoverFallback: coverFallbackCb.checked
        });
        startBtn.textContent = summary && summary.failed > 0 ? `失败/未执行 ${summary.failed} 个，请查看日志` : "全部完成";
      } catch (err) {
        recordError(err);
        onLog(`错误: ${err.message}`);
        startBtn.textContent = "出错，请重试";
      } finally {
        setIsUploading(false);
        startBtn.disabled = false;
        stopBtn.style.display = "none";
        setTimeout(updateReportTs, 300);
      }
    };
    startBtn.addEventListener("click", startClickHandler);
    document.getElementById("bili-helper-files").addEventListener("change", (e) => {
      const files = Array.from(e.target.files);
      if (files.length === 0) return;
      document.getElementById("bili-helper-file-list").style.display = "block";
      document.getElementById("bili-helper-count").textContent = `已选择 ${files.length} 个视频文件`;
      const preview = document.getElementById("bili-helper-files-preview");
      preview.innerHTML = "";
      files.forEach((f, i) => {
        const div = document.createElement("div");
        div.className = "bili-helper-file-item";
        div.textContent = `${i + 1}. ${f.name} (${(f.size / 1024 / 1024).toFixed(1)}MB)`;
        div.title = `标题: ${parseTitle(f.name)}`;
        preview.appendChild(div);
      });
    });
  }

  // src/content/core/autoFilesGuard.js
  var HEX_RE = (n) => new RegExp(`^[0-9a-f]{${n}}$`);
  var FILE_ID_RE = HEX_RE(32);
  var DOWNLOAD_TOKEN_RE = HEX_RE(48);
  var DONE_TOKEN_RE = HEX_RE(64);
  var MAX_AUTO_FILES = 200;
  function parseAndValidateAutoFiles(autoFilesParam) {
    if (typeof autoFilesParam !== "string" || !autoFilesParam.trim()) {
      return { ok: false, reason: "autoFiles 参数为空" };
    }
    const rawList = autoFilesParam.split(",").map((u) => u.trim()).filter(Boolean);
    if (!rawList.length || rawList.length > MAX_AUTO_FILES) {
      return { ok: false, reason: `文件数量不合法（1~${MAX_AUTO_FILES}）` };
    }
    let origin = "";
    let doneToken = "";
    const fileUrls = [];
    for (const raw of rawList) {
      let u;
      try {
        u = new URL(raw);
      } catch {
        return { ok: false, reason: "包含无法解析的 URL" };
      }
      if (u.protocol !== "http:") return { ok: false, reason: "只允许 http 协议的本地文件服务地址" };
      if (u.hostname !== "127.0.0.1") return { ok: false, reason: "文件地址主机必须是 127.0.0.1" };
      if (u.username || u.password) return { ok: false, reason: "URL 不允许包含用户名或密码" };
      const port = Number(u.port);
      if (!u.port || !Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, reason: "本地文件服务端口不合法" };
      }
      const fileId = u.searchParams.get("fileId") || "";
      const token = u.searchParams.get("token") || "";
      const batchToken = u.searchParams.get("doneToken") || "";
      if (!FILE_ID_RE.test(fileId) || !DOWNLOAD_TOKEN_RE.test(token) || !DONE_TOKEN_RE.test(batchToken)) {
        return { ok: false, reason: "缺少有效的随机文件 ID 或访问令牌" };
      }
      if (!origin) {
        origin = u.origin;
        doneToken = batchToken;
      } else if (u.origin !== origin || batchToken !== doneToken) {
        return { ok: false, reason: "同一批次的所有文件地址必须属于同一服务端口与批次令牌" };
      }
      fileUrls.push(u.href);
    }
    return { ok: true, fileUrls, origin, doneToken };
  }
  function extractSafeFileName(fileUrl, index = 0) {
    const fallback = `video_${index + 1}.mp4`;
    try {
      const raw = new URL(fileUrl).searchParams.get("name") || "";
      const clean = raw.replace(/[\\/]/g, "_").replace(/[\u0000-\u001f<>:"|?*]/g, "_").trim().slice(0, 180);
      return clean || fallback;
    } catch {
      return fallback;
    }
  }

  // src/content/core/download.js
  async function downloadFileWithProgress(url, name, onLog = () => {
  }, signal, fetchImpl) {
    const doFetch = fetchImpl || ((u, init) => fetch(u, init));
    const resp = await doFetch(url, { signal });
    if (!resp.ok) throw new Error(`下载失败: HTTP ${resp.status}`);
    const header = (k) => resp.headers && typeof resp.headers.get === "function" ? resp.headers.get(k) : null;
    const total = Number(header("content-length")) || 0;
    const rawType = header("content-type") || "";
    const mime = rawType.includes("video/") ? rawType : "video/mp4";
    if (!resp.body || typeof resp.body.getReader !== "function") {
      onLog("正在读取视频文件...");
      const blob = await resp.blob();
      if (signal && signal.aborted) throw new Error("下载已手动取消");
      onLog(`已获取: ${name} (${(blob.size / 1048576).toFixed(1)}MB)`);
      return new File([blob], name, { type: "video/mp4" });
    }
    const reader = resp.body.getReader();
    const chunks = [];
    let received = 0;
    let nextPct = 10;
    let nextMb = 32;
    try {
      for (; ; ) {
        if (signal && signal.aborted) {
          try {
            await reader.cancel();
          } catch {
          }
          throw new Error("下载已手动取消");
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          chunks.push(value);
          received += value.byteLength;
          if (total > 0) {
            const pct = Math.floor(received / total * 100);
            if (pct >= nextPct) {
              onLog(`下载进度: ${Math.min(100, pct)}% (${(received / 1048576).toFixed(1)}/${(total / 1048576).toFixed(1)}MB)`);
              while (nextPct <= pct) nextPct += 10;
            }
          } else if (received / 1048576 >= nextMb) {
            onLog(`已下载 ${(received / 1048576).toFixed(1)}MB...`);
            while (received / 1048576 >= nextMb) nextMb += 32;
          }
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
      }
    }
    if (!received) throw new Error("下载内容为空（0 字节）");
    onLog(`已获取: ${name} (${(received / 1048576).toFixed(1)}MB)`);
    return new File(chunks, name, { type: mime });
  }

  // src/content/index.js
  (function() {
    "use strict";
    if (document.getElementById("bili-helper-panel")) return;
    createPanel();
    console.log("[B站投稿助手] 面板已注入");
    const toBool2 = (v) => v === true || v === "true";
    let hiddenSince = null;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        hiddenSince = Date.now();
      } else if (hiddenSince) {
        const seconds = Math.round((Date.now() - hiddenSince) / 1e3);
        if (isUploading && seconds >= 2) {
          const msg = `⚠️ 页面曾被隐藏 ${seconds}s，期间浏览器可能节流了投稿流程，请确认投稿状态`;
          logBuffer.push(msg);
          if (logBuffer.length > MAX_LOG_BUFFER) logBuffer.shift();
          appendLogLine(document.getElementById("bili-helper-log-content"), msg);
          console.log("[B站投稿助手]", msg);
        }
        hiddenSince = null;
      }
    });
    const urlParams = new URLSearchParams(window.location.search);
    const autoFilesParam = urlParams.get("autoFiles");
    if (autoFilesParam) {
      urlParams.delete("autoFiles");
      const newSearch = urlParams.toString();
      history.replaceState(null, "", location.pathname + (newSearch ? "?" + newSearch : "") + location.hash);
      const guard = parseAndValidateAutoFiles(autoFilesParam);
      if (!guard.ok) {
        console.warn("[B站投稿助手] 已拒绝未授权的 autoFiles 自动上传请求:", guard.reason);
        const logDiv = document.getElementById("bili-helper-log");
        const logContent = document.getElementById("bili-helper-log-content");
        if (logDiv) logDiv.style.display = "block";
        if (logContent) logContent.textContent = "已拒绝非本 App 签发的自动上传链接：" + guard.reason + "\n";
        return;
      }
      const { fileUrls, origin: fileServerOrigin, doneToken } = guard;
      console.log("[B站投稿助手] 检测到本 App 的自动上传参数，文件数:", fileUrls.length);
      setTimeout(async () => {
        logBuffer.length = 0;
        const logDiv = document.getElementById("bili-helper-log");
        const logContent = document.getElementById("bili-helper-log-content");
        if (logDiv) logDiv.style.display = "block";
        const onLog = (msg) => {
          appendLogLine(logContent, msg);
          logBuffer.push(msg);
          if (logBuffer.length > MAX_LOG_BUFFER) logBuffer.shift();
          console.log("[B站投稿助手]", msg);
        };
        onLog("收到视频合并app的自动上传指令（已通过来源与令牌校验）...");
        setIsUploading(true);
        try {
          await migrateLegacyLocalStorage(Object.values(STORAGE_KEYS));
          const visText = getAllowedVisibility(await getStoredValue(STORAGE_KEYS.visibility, "仅自己可见"));
          const draftOnly = toBool2(await getStoredValue(STORAGE_KEYS.draftOnly, false));
          const allowCoverFallback = toBool2(await getStoredValue(STORAGE_KEYS.coverFallback, false));
          const lazyItems = fileUrls.map((url, i) => {
            const fileName = extractSafeFileName(url, i);
            return {
              name: fileName,
              load: (signal) => {
                onLog(`正在下载第 ${i + 1}/${fileUrls.length} 个视频: ${fileName}`);
                return downloadFileWithProgress(url, fileName, onLog, signal);
              }
            };
          });
          onLog(`共 ${lazyItems.length} 个视频待处理（按需逐个下载），可见范围：${visText}`);
          onLog("");
          const summary = await batchUpload(lazyItems, onLog, visText, { draftOnly, allowCoverFallback });
          if (summary && summary.failed === 0 && summary.succeeded === lazyItems.length) {
            onLog("");
            onLog("===== 全部处理完成 =====");
            try {
              const signalResp = await fetch(
                fileServerOrigin + "/?signal=done&token=" + encodeURIComponent(doneToken)
              );
              if (signalResp.ok) onLog("已通知 App 投稿完成");
              else onLog("通知 App 完成信号被拒绝（令牌已失效或服务已重启），请手动确认投稿结果");
            } catch (e) {
              console.log("[B站投稿助手] 发送完成信号失败:", e);
            }
          } else {
            onLog("");
            onLog(`⚠️ 本批有 ${summary ? summary.failed : lazyItems.length} 个视频未确认成功，未发送完成信号，App 不会自动关闭`);
          }
        } catch (err) {
          recordError(err);
          onLog(`错误: ${err.message}`);
        } finally {
          setIsUploading(false);
        }
      }, 800);
    }
  })();
})();
