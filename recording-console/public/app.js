/* 录播控制台前端 */
(() => {
  'use strict';

  const EMBED = document.documentElement.classList.contains('embed');
  const TABS = EMBED ? ['rooms', 'videos', 'settings'] : ['rooms', 'videos', 'merge', 'settings'];

  const state = {
    tab: 'rooms',
    rooms: [],
    roomFilter: 'all',
    roomQuery: '',
    videos: [],
    owners: [],
    videoKind: '',
    videoOwner: '',
    videoQuery: '',
    overview: null,
    config: null,
    notified: new Set(),
    firstRooms: true,
    hls: null,
    playingId: null,
    playerMode: null,
    liveRoomId: null,
    playerSeq: 0,
    videoSeq: 0,
    videoTotal: 0,
    addPlatform: localStorage.getItem('dash_add_platform') || 'DouYin',
    token: localStorage.getItem('dash_token') || ''
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  // 异常提示条（读不到数据时出现） + 侧边栏连接状态
  function setStatus(text) {
    const bar = $('#statusBar');
    if (bar) {
      bar.textContent = text;
      bar.hidden = false;
    }
    const side = $('#sideStatus');
    if (side) {
      side.textContent = text;
      const foot = $('#sideFoot');
      if (foot) foot.classList.add('err');
    }
  }
  function clearStatusError() {
    const bar = $('#statusBar');
    if (bar) {
      bar.hidden = true;
      bar.textContent = '';
    }
    const side = $('#sideStatus');
    if (side) {
      side.textContent = '已连接';
      const foot = $('#sideFoot');
      if (foot) foot.classList.remove('err');
    }
  }

  const PLATFORM = { DouYin: '抖音', DouYu: '斗鱼', HuYa: '虎牙', Bilibili: '哔哩哔哩', XHS: '小红书', TikTok: 'TikTok', Kuaishou: '快手' };
  const platformName = (id) => PLATFORM[id] || id;

  // 手机端只填房间号：按平台拼出直播间地址
  const PROVIDER_URL = {
    DouYin: (id) => `https://live.douyin.com/${id}`,
    Bilibili: (id) => `https://live.bilibili.com/${id}`,
    HuYa: (id) => `https://www.huya.com/${id}`,
    DouYu: (id) => `https://www.douyu.com/${id}`
  };

  // ---------- 基础工具 ----------
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  function fmtDuration(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '--:--';
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
  }

  function fmtBytes(n) {
    if (!Number.isFinite(n) || n < 0) return '-';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < u.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(v >= 10 ? 1 : 2)} ${u[i]}`;
  }

  function fmtTime(ms, withYear = false) {
    if (!ms) return '-';
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    const md = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    return withYear ? `${d.getFullYear()}-${md}` : md;
  }

  function fmtClock(ms) {
    if (!ms) return '--:--:--';
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function relTime(ms) {
    if (!ms) return '';
    const diff = Date.now() - ms;
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
    return `${Math.floor(diff / 86400000)} 天前`;
  }

  let authPromptPromise = null;
  async function api(path, opts = {}) {
    const url = new URL(path, location.origin);
    if (state.token) url.searchParams.set('token', state.token);
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...(state.token ? { 'X-Token': state.token } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    let json = null;
    try {
      json = await res.json();
    } catch (e) {
      json = null;
    }
    if (res.status === 401) {
      // 多个轮询（总览/房间）同时 401 时只弹一个口令框
      if (!authPromptPromise) {
        authPromptPromise = Promise.resolve()
          .then(() => {
            const t = prompt('这个控制台设了访问口令，请输入：', '');
            if (t && t.trim()) {
              state.token = t.trim();
              localStorage.setItem('dash_token', state.token);
              location.reload();
            }
          })
          .finally(() => {
            authPromptPromise = null;
          });
      }
      await authPromptPromise;
      throw new Error('需要访问口令');
    }
    if (!res.ok) throw new Error((json && json.error) || `请求失败 ${res.status}`);
    return json;
  }

  function toast(msg, type = '') {
    const box = $('#toasts');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.innerHTML = esc(msg);
    box.appendChild(el);
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 260);
    }, 3200);
  }

  // 弹层打开时把后面的页面锁住：以前没锁，手指在播放面板上滑，
  // 背景列表会跟着一起滚（安卓 WebView 上特别明显）
  let lockedScrollY = 0;
  let sheetOpenedAt = 0;
  function syncSheetLock() {
    const anyOpen = $$('.sheet').some((s) => !s.hidden);
    const root = document.documentElement;
    const body = document.body;
    if (anyOpen) {
      if (!root.classList.contains('sheet-open')) {
        lockedScrollY = window.scrollY || 0;
        sheetOpenedAt = Date.now();
        // 先把页面顶到「看起来没动」的位置，再固定住，避免锁滚动时整页跳回顶部
        body.style.top = `-${lockedScrollY}px`;
        root.classList.add('sheet-open');
        body.classList.add('sheet-open');
      }
    } else if (root.classList.contains('sheet-open')) {
      root.classList.remove('sheet-open');
      body.classList.remove('sheet-open');
      body.style.top = '';
      window.scrollTo(0, lockedScrollY);
    }
  }

  // 确认弹层正在等结果时，用别的方式关掉它（下滑关闭 / Esc）也要把 Promise 收掉
  let confirmCloser = null;
  function confirmDialog(title, text, okText = '确定') {
    return new Promise((resolve) => {
      $('#confirmTitle').textContent = title;
      $('#confirmText').textContent = text;
      $('#confirmOk').textContent = okText;
      const sheet = $('#sheetConfirm');
      sheet.hidden = false;
      syncSheetLock();
      const close = (v) => {
        if (confirmCloser !== close) return;
        confirmCloser = null;
        sheet.hidden = true;
        syncSheetLock();
        $('#confirmOk').onclick = null;
        sheet.querySelectorAll('[data-confirm-close]').forEach((b) => (b.onclick = null));
        resolve(v);
      };
      confirmCloser = close;
      $('#confirmOk').onclick = () => close(true);
      sheet.querySelectorAll('[data-confirm-close]').forEach((b) => (b.onclick = () => close(false)));
    });
  }

  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = 880;
      g.gain.value = 0.08;
      o.connect(g).connect(ctx.destination);
      o.start();
      setTimeout(() => {
        o.frequency.value = 1180;
      }, 160);
      setTimeout(() => {
        o.stop();
        ctx.close();
      }, 420);
    } catch (e) {
      /* 忽略 */
    }
  }

  // ---------- 数据 ----------
  async function loadOverview() {
    try {
      const data = await api('/api/overview');
      state.overview = data;
      renderOverview();
    } catch (e) {
      setStatus(`连接失败：${e.message}`);
    }
  }
  async function loadRooms(force = false) {
    try {
      const data = await api(`/api/rooms${force ? '?force=1' : ''}`);
      state.rooms = data.list || [];
      clearStatusError();
      // 顶栏去掉后，房间数写在侧边栏底部（桌面看得到；手机看总览卡）
      const side = $('#sideStatus');
      if (side) {
        side.textContent = data.error ? `桌面端异常：${data.error}` : `${state.rooms.length} 个直播间 · ${state.rooms.filter((r) => r.recording).length} 个在录`;
        const foot = $('#sideFoot');
        if (foot) foot.classList.toggle('err', !!data.error);
      }
      checkNewLive();
      renderRooms();
    } catch (e) {
      setStatus(`读取直播间失败：${e.message}`);
    }
  }

  const VIDEO_PAGE_SIZE = 200;
  async function loadVideos(force = false, append = false) {
    const seq = ++state.videoSeq;
    const params = new URLSearchParams();
    if (state.videoOwner) params.set('owner', state.videoOwner);
    if (state.videoQuery.trim()) params.set('q', state.videoQuery.trim());
    if (state.videoKind === 'recording') params.set('recording', '1');
    else if (state.videoKind) params.set('kind', state.videoKind);
    if (force) params.set('force', '1');
    if (append) {
      params.set('limit', String(VIDEO_PAGE_SIZE));
      params.set('offset', String(state.videos.length));
    } else {
      // 5 秒轮询时按已加载条数取回当前列表，避免把用户点出来的“加载更多”缩回第一页
      params.set('limit', String(Math.min(1000, Math.max(VIDEO_PAGE_SIZE, state.videos.length || VIDEO_PAGE_SIZE))));
      params.set('offset', '0');
    }
    try {
      const data = await api(`/api/videos?${params.toString()}`);
      if (seq !== state.videoSeq) return;
      state.owners = data.owners || [];
      const list = data.list || [];
      if (append) {
        const seen = new Set(state.videos.map((v) => v.id));
        state.videos = state.videos.concat(list.filter((v) => !seen.has(v.id)));
      } else {
        state.videos = list;
      }
      state.videoTotal = Number.isFinite(data.total) ? data.total : state.videos.length;
      renderOwners();
      renderVideos();
    } catch (e) {
      if (seq !== state.videoSeq) return;
      toast(`读取视频失败：${e.message}`, 'err');
    }
  }

  async function reloadVideos(force = false) {
    state.videos = [];
    state.videoTotal = 0;
    await loadVideos(force, false);
  }

  function checkNewLive() {
    const living = state.rooms.filter((r) => r.living);
    if (state.firstRooms) {
      state.firstRooms = false;
      living.forEach((r) => state.notified.add(r.id));
      return;
    }
    for (const r of living) {
      if (!state.notified.has(r.id)) {
        state.notified.add(r.id);
        if (localStorage.getItem('dash_notify') !== '0') {
          toast(`🔴 ${r.name} 开播了：${r.title || '直播中'}`, 'ok');
          beep();
        }
      }
    }
    for (const id of [...state.notified]) {
      if (!living.find((r) => r.id === id)) state.notified.delete(id);
    }
  }

  // ---------- 渲染：总览 ----------
  // 每 5 秒轮询一次，值没变就不碰 DOM（省掉样式重算和布局）
  const ovCache = { rec: null, on: null, living: null, disk: null, fill: null, foot: null };

  // 数字滚动：每位数字是一列 0–9，只在数值变化时改 transform（走合成层）。
  // 位数不变 → 就地滑动（这才是「滚动」）；位数变了 → 重建，第一帧不播动画。
  // 精简模式直接换字。
  const ROLL_STRIP = '0\n1\n2\n3\n4\n5\n6\n7\n8\n9';
  const isDigit = (ch) => ch >= '0' && ch <= '9';
  function rollText(el, text) {
    if (state.fx === 'lite') {
      el.textContent = text;
      el.removeAttribute('aria-label');
      el._roll = null;
      return;
    }
    const prev = el._roll;
    if (prev && prev.length === text.length && [...text].every((ch, i) => isDigit(ch) === prev[i])) {
      const strips = el.querySelectorAll('.roll-strip');
      let k = 0;
      [...text].forEach((ch, i) => {
        if (!isDigit(ch)) return;
        strips[k++].style.transform = `translate3d(0,${-Number(ch)}em,0)`;
      });
      el._roll = [...text].map((ch) => isDigit(ch));
      el.setAttribute('aria-label', text);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const ch of text) {
      if (isDigit(ch)) {
        const col = document.createElement('span');
        col.className = 'roll';
        col.setAttribute('aria-hidden', 'true');
        const strip = document.createElement('span');
        strip.className = 'roll-strip';
        strip.textContent = ROLL_STRIP;
        strip.style.transform = `translate3d(0,${-Number(ch)}em,0)`;
        col.appendChild(strip);
        frag.appendChild(col);
      } else {
        frag.appendChild(document.createTextNode(ch));
      }
    }
    el.classList.add('roll-ready');
    el.replaceChildren(frag);
    el.setAttribute('aria-label', text);
    el._roll = [...text].map((ch) => isDigit(ch));
    requestAnimationFrame(() => el.classList.remove('roll-ready'));
  }

  function renderOverview() {
    const o = state.overview;
    if (!o) return;
    const rec = String(o.rooms.recording);
    if (ovCache.rec !== rec) {
      ovCache.rec = rec;
      rollText($('#statRecording'), rec);
    }
    const on = !!o.rooms.recording;
    if (ovCache.on !== on) {
      ovCache.on = on;
      $('#heroRec').classList.toggle('on', on);
    }
    const living = String(o.rooms.living);
    if (ovCache.living !== living) {
      ovCache.living = living;
      const el = $('#statLiving');
      rollText(el, living);
      el.classList.toggle('live', !!o.rooms.living);
    }
    const disk = o.disk ? fmtBytes(o.disk.free) : '-';
    if (ovCache.disk !== disk) {
      ovCache.disk = disk;
      rollText($('#statDisk'), disk);
    }
    // 进度条用 scaleX 而不是 width：只走合成层，不触发布局
    const fill = o.disk ? Math.max(0, Math.min(1, o.disk.usedPercent / 100)) : 0;
    if (ovCache.fill !== fill) {
      ovCache.fill = fill;
      $('#diskFill').style.transform = `scaleX(${fill})`;
    }
    const parts = [];
    parts.push(`<span>今日场次 <b>${o.library.todayCount}</b></span>`);
    parts.push(`<span>房间 <b>${o.rooms.total}</b></span>`);
    parts.push(`<span>监控中 <b>${o.rooms.monitoring}</b></span>`);
    parts.push(`<span>今日录制 <b>${fmtBytes(o.library.todaySize)}</b></span>`);
    parts.push(`<span>库存 <b>${o.library.sessions}</b> 场 / ${fmtBytes(o.library.totalSize)}</span>`);
    if (o.disk) parts.push(`<span>磁盘已用 <b>${o.disk.usedPercent}%</b></span>`);
    if (o.merger && o.merger.status && !EMBED) {
      const s = o.merger.status;
      parts.push(`<span>合并面板 <b>${s.status === 'idle' ? '空闲' : '忙碌'}</b></span>`);
    }
    const foot = parts.join('');
    if (ovCache.foot !== foot) {
      ovCache.foot = foot;
      $('#heroFoot').innerHTML = foot;
    }
  }

  // ---------- 渲染：直播间 ----------
  function roomVisible(r) {
    const f = state.roomFilter;
    if (f === 'living' && !r.living) return false;
    if (f === 'recording' && !r.recording) return false;
    if (f === 'monitor' && !r.autoCheck) return false;
    if (f === 'paused' && r.autoCheck) return false;
    const q = state.roomQuery.trim().toLowerCase();
    if (q) {
      const hay = `${r.name} ${r.owner} ${r.channelId} ${r.title} ${r.platform}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  // ---------- 列表复用（关键：不要每次轮询都把整张卡片重建，封面才不会一闪一闪） ----------
  const listStores = new WeakMap();

  function htmlToNode(html) {
    const t = document.createElement('template');
    t.innerHTML = String(html).trim();
    return t.content.firstElementChild;
  }

  // 按 id 复用卡片：数据没变就原样留着；变了才重建，但会把旧封面 img 直接搬过去，
  // img 节点不被销毁，浏览器就不会重新解码/重新请求，自然不闪。
  function mountList(box, items, { keyOf, sigOf, build, carry = [] }) {
    const prevStore = listStores.get(box) || new Map();
    const nextStore = new Map();
    const frag = document.createDocumentFragment();
    // 4) 新卡片浮现：只有「上一轮不存在」的条目才算新；每次最多 8 张错峰，
    //    其余直接显示（200 张一起播入场动画反而会卡）。
    let enterCount = 0;
    for (const item of items) {
      const key = keyOf(item);
      const sig = sigOf(item);
      const prev = prevStore.get(key);
      let node;
      if (prev && prev.sig === sig) {
        node = prev.node;
      } else {
        node = htmlToNode(build(item));
        if (!prev && state.fx !== 'lite' && enterCount < 8) {
          node.classList.add('enter');
          node.style.setProperty('--i', enterCount++);
        }
        if (prev) {
          for (const sel of carry) {
            const oldEl = prev.node.querySelector(sel);
            if (!oldEl || oldEl.tagName !== 'IMG' || !oldEl.getAttribute('src')) continue;
            const newEl = node.querySelector(sel);
            if (!newEl || newEl.tagName !== 'IMG') continue;
            newEl.replaceWith(oldEl);
            const holder = node.querySelector('.thumb');
            const ph = holder && holder.querySelector('svg');
            if (ph) ph.remove();
          }
        }
      }
      frag.appendChild(node);
      nextStore.set(key, { node, sig });
    }
    box.replaceChildren(frag);
    listStores.set(box, nextStore);
    return nextStore;
  }

  function roomSig(r) {
    return [
      r.id,
      r.name,
      r.living ? 1 : 0,
      r.recording ? 1 : 0,
      r.autoCheck ? 1 : 0,
      r.state || '',
      r.title || '',
      r.lastRecordMs || 0,
      r.liveStartMs || 0,
      r.avatar || ''
    ].join('|');
  }

  function renderRooms() {
    const box = $('#roomList');
    const list = state.rooms.filter(roomVisible);
    if (!list.length) {
      closeSwipeIn(box);
      listStores.set(box, new Map());
      box.replaceChildren(
        htmlToNode(`<div class="empty">
        <svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.6"/><path d="M9 9l6 6M15 9l-6 6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
        <div>没有符合条件的直播间</div>
      </div>`)
      );
      return;
    }
    const store = mountList(box, list, { keyOf: (r) => r.id, sigOf: roomSig, build: roomHtml, carry: ['.avatar'] });
    keepSwipeAfterRender(box, store);
    // 录制中的时长/体积每轮都在变，原位更新文字，避免每 5 秒整张卡片重建。
    for (const r of list) {
      const entry = store.get(r.id);
      if (!entry) continue;
      const node = entry.node;
      const time = r.recordTime || '';
      if (time && node._recTime !== time) {
        node._recTime = time;
        if (!node._recTimeEl) node._recTimeEl = node.querySelector('.rec-time');
        if (node._recTimeEl) node._recTimeEl.textContent = time;
      }
      const size = r.recordSize || '';
      if (size && node._recSize !== size) {
        node._recSize = size;
        if (!node._recSizeEl) node._recSizeEl = node.querySelector('.rec-size');
        if (node._recSizeEl) node._recSizeEl.textContent = size;
      }
      if (r.recording) {
        const rateTxt = r.recordRate || '测码率…';
        if (node._recRateVal !== rateTxt) {
          node._recRateVal = rateTxt;
          if (!node._recRateEl) node._recRateEl = node.querySelector('.rec-rate');
          if (node._recRateEl) node._recRateEl.textContent = rateTxt;
        }
        const resTxt = r.recordRes || '检测中…';
        if (node._recResVal !== resTxt) {
          node._recResVal = resTxt;
          if (!node._recResEl) node._recResEl = node.querySelector('.rec-res');
          if (node._recResEl) node._recResEl.textContent = resTxt;
        }
        const okLabel = r.recordOkLabel || '检测中';
        if (node._recOkVal !== okLabel || node._recOkFlag !== r.recordOk) {
          node._recOkVal = okLabel;
          node._recOkFlag = r.recordOk;
          if (!node._recOkEl) node._recOkEl = node.querySelector('.rec-ok');
          if (node._recOkEl) {
            node._recOkEl.textContent = okLabel;
            node._recOkEl.className = 'rec-ok ' + (r.recordOk === true ? 'ok' : (r.recordOk === false ? 'bad' : 'wait'));
          }
        }
      }
    }
    // 2) 呼吸光环：同屏超过 8 个就整列降级成静态描边（只数数据，不读布局）
    box.classList.toggle('breath-off', list.filter((r) => r.living || r.recording).length > 8);
    tickTimers();
  }

  function roomHtml(r) {
    const cls = ['room'];
    if (r.recording) cls.push('recording');
    if (r.living) cls.push('living');
    const avatar = r.avatar
      ? `<img class="avatar" src="${esc(r.avatar)}" referrerpolicy="no-referrer" loading="lazy" onerror="this.style.visibility='hidden'">`
      : `<div class="avatar"></div>`;
    const badges = [`<span class="badge platform">${esc(r.platform)}</span>`];
    if (r.living) badges.push(`<span class="badge live">直播中</span>`);
    if (r.recording) badges.push(`<span class="badge rec">录制中</span>`);
    if (!r.autoCheck) badges.push(`<span class="badge off">未监控</span>`);

    const meta = [];
    if (r.living && r.liveStartMs) {
      meta.push(`<span>已播 <b class="timer" data-start="${r.liveStartMs}">${fmtDuration((Date.now() - r.liveStartMs) / 1000)}</b></span>`);
    }
    if (r.recording && r.recordTime) meta.push(`<span>录制 <b class="timer rec-time">${esc(r.recordTime)}</b></span>`);
    if (r.recording && r.recordSize) meta.push(`<span class="rec-size">${esc(r.recordSize)}</span>`);
    if (r.recording) meta.push(`<span class="rec-rate">${esc(r.recordRate || '测码率…')}</span>`);
    if (r.recording) {
      const okCls = r.recordOk === true ? 'ok' : (r.recordOk === false ? 'bad' : 'wait');
      meta.push(`<span class="rec-res-wrap"><b class="rec-res">${esc(r.recordRes || '检测中…')}</b><i class="rec-ok ${okCls}">${esc(r.recordOkLabel || '检测中')}</i></span>`);
    }
    if (!r.living && r.lastRecordMs) meta.push(`<span>上次录制 ${fmtTime(r.lastRecordMs)}（${relTime(r.lastRecordMs)}）</span>`);
    if (!r.living && !r.lastRecordMs) meta.push(`<span>还没录过</span>`);

    // 卡片上只留一个主操作：此刻最可能要做的那件事；其余收进右上角「⋯」
    const p = roomPrimary(r);

    return `<div class="${cls.join(' ')}" data-id="${r.id}">
      <div class="swipe-actions">
        <button class="swipe-btn" data-more="${r.id}">更多</button>
        <button class="swipe-btn danger" data-act="remove" data-id="${r.id}">删除</button>
      </div>
      <div class="swipe-body">
        <button class="icon-btn room-more" data-more="${r.id}" aria-label="更多操作" title="更多操作">
          <svg viewBox="0 0 24 24" fill="none"><circle cx="5" cy="12" r="1.9" fill="currentColor"/><circle cx="12" cy="12" r="1.9" fill="currentColor"/><circle cx="19" cy="12" r="1.9" fill="currentColor"/></svg>
        </button>
        <div class="avatar-wrap">${avatar}</div>
        <div class="room-body">
          <div class="room-top">
            <span class="room-name">${esc(r.name)}</span>
            ${badges.join('')}
          </div>
          <div class="room-title">${esc(r.living ? r.title || '直播中' : r.state === 'check-error' ? '检查出错' : '未开播')}</div>
          <div class="room-meta">${meta.join('<span class="dot">·</span>')}</div>
        </div>
        <div class="room-side">
          <button class="act ${p.cls}" data-act="${p.act}" data-id="${r.id}">${p.label}</button>
        </div>
      </div>
    </div>`;
  }

  // 主操作随状态变：正在录 → 看直播；直播中没录 → 开始录制；没直播但有监控 → 手动录制；监控关着 → 开启监控
  function roomPrimary(r) {
    if (r.recording) return { act: 'live', label: '看直播', cls: 'cyan' };
    if (r.living) return { act: 'start', label: '开始录制', cls: 'primary' };
    if (r.autoCheck) return { act: 'start', label: '手动录制', cls: 'primary' };
    return { act: 'toggle', label: '开启监控', cls: 'primary' };
  }

  // 右上角「⋯」里的完整操作表
  const ICON = {
    videos: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.5v5l4.5-2.5z" fill="currentColor"/>',
    live: '<circle cx="12" cy="12" r="3" fill="currentColor"/><path d="M6.3 6.3a8 8 0 0 0 0 11.4M17.7 6.3a8 8 0 0 1 0 11.4"/>',
    cut: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2.5"/>',
    toggle: '<path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1M5.6 18.4l2.1-2.1m8.6-8.6 2.1-2.1"/>',
    rename: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z"/>',
    remove: '<path d="M4 7h16M9 7V5h6v2M6.5 7l1 13h9l1-13"/>'
  };
  const icon = (k) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON[k] || ''}</svg>`;

  function openActions(id) {
    const r = state.rooms.find((x) => x.id === id);
    if (!r) return;
    $('#actionsTitle').textContent = r.name;
    const items = [{ act: 'videos', label: '看 TA 的视频', icon: 'videos' }];
    if (r.living) items.push({ act: 'live', label: '看直播', icon: 'live' });
    if (r.recording) {
      items.push({ act: 'cut', label: '切割', icon: 'cut' });
      items.push({ act: 'stop', label: '停止录制', icon: 'stop', danger: true });
    }
    items.push({ act: 'toggle', label: r.autoCheck ? '暂停监控' : '开启监控', icon: 'toggle' });
    items.push({ act: 'rename', label: '备注', icon: 'rename' });
    items.push({ act: 'remove', label: '删除直播间', icon: 'remove', danger: true });
    $('#actionsList').innerHTML = items
      .map((it) => `<button class="action-item${it.danger ? ' danger' : ''}" data-act="${it.act}" data-id="${r.id}">${icon(it.icon)}<span>${it.label}</span></button>`)
      .join('');
    $('#sheetActions').hidden = false;
    syncSheetLock();
  }

  // 点房间卡片主体：跳到视频页并按这个主播筛（纯前端，复用现有筛选状态）
  function gotoOwnerVideos(id) {
    const r = state.rooms.find((x) => x.id === id);
    if (!r) return;
    // 没匹配到主播名的房间（纯房间号）用房间名兜底；还是没有就明说，别让人以为筛选生效了
    const owner = r.owner || (state.owners.some((o) => o.owner === r.name) ? r.name : '');
    state.videoOwner = owner;
    state.videoKind = '';
    state.videoQuery = '';
    state.videos = [];
    state.videoTotal = 0;
    state.videoSeq++;
    const search = $('#videoSearch');
    if (search) search.value = '';
    // 立刻重画，不等下一轮轮询（否则点了之后要等最多 5 秒才看到筛选结果）
    const first = $('#videoChips .chip[data-kind=""]');
    $$('#videoChips .chip').forEach((x) => x.classList.toggle('active', x === first));
    if (first) setSegIndex($('#videoChips'), first);
    renderOwners();
    renderVideos();
    switchTab('videos');
    if (!owner) toast('这个直播间还没匹配到主播名，先看全部视频');
  }

  // 每秒跳一次：文字没变就不写 DOM（以前 60 个房间每秒全写一遍，样式重算很贵）
  function tickTimers() {
    const now = Date.now();
    for (const el of $$('.timer[data-start]')) {
      const start = Number(el.dataset.start);
      if (!start) continue;
      const txt = fmtDuration((now - start) / 1000);
      if (el._txt !== txt) {
        el._txt = txt;
        el.textContent = txt;
      }
    }
  }
  setInterval(tickTimers, 1000);

  // ---------- 渲染：视频 ----------
  let ownersSig = '';
  function renderOwners() {
    const box = $('#ownerChips');
    const items = [`<button class="chip ${state.videoOwner === '' ? 'active' : ''}" data-owner="">全部主播</button>`];
    for (const o of state.owners.slice(0, 200)) {
      items.push(
        `<button class="chip ${state.videoOwner === o.owner ? 'active' : ''}" data-owner="${esc(o.owner)}">${esc(o.owner)}${o.recording ? ' ●' : ''}</button>`
      );
    }
    const html = items.join('');
    if (html === ownersSig) return;
    ownersSig = html;
    box.innerHTML = html;
  }

  function videoVisible(v) {
    if (state.videoKind === 'recording') {
      if (!v.recording) return false;
    } else if (state.videoKind && v.kind !== state.videoKind) return false;
    if (state.videoOwner && v.owner !== state.videoOwner) return false;
    const q = state.videoQuery.trim().toLowerCase();
    if (q) {
      const hay = `${v.owner} ${v.title} ${v.platform} ${v.startMs ? fmtTime(v.startMs, true) : ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function videoSig(v) {
    return [
      v.id,
      v.recording ? 1 : 0,
      v.startMs || 0,
      v.fileCount,
      v.recording ? '' : v.totalSize,
      v.kind,
      v.owner,
      v.title || '',
      v.platform || '',
      v.live ? v.live.title || '' : '',
      v.live && v.live.danmaNum != null ? v.live.danmaNum : ''
    ].join('|');
  }

  function videoDurText(v) {
    return v.durationSec ? fmtDuration(v.durationSec) : v.recording ? '录制中' : '--:--';
  }

  function videoMetaHtml(v) {
    const meta = [];
    meta.push(`<span>${fmtTime(v.startMs, true)}</span>`);
    if (v.fileCount > 1) meta.push(`<span>${v.fileCount} 段</span>`);
    if (v.durationSec && v.recordedSec && v.durationSec - v.recordedSec > 300 && !v.recording) {
      meta.push(`<span>有效 ${fmtDuration(v.recordedSec)}</span>`);
    }
    meta.push(`<span>${fmtBytes(v.totalSize)}</span>`);
    const resCls = v.resOk === true ? 'ok' : v.resOk === false ? 'bad' : 'wait';
    const resLabel = v.resLabel || '检测中';
    meta.push(`<span class="rec-res-wrap v-res">${v.res ? `<b class="rec-res">${esc(v.res)}</b>` : ''}<i class="rec-ok ${resCls}">${esc(resLabel)}</i></span>`);
    if (v.live && v.live.danmaNum) meta.push(`<span>弹幕 ${v.live.danmaNum}</span>`);
    return meta.join('');
  }

  function renderVideos() {
    const box = $('#videoList');
    const list = state.videos.filter(videoVisible);
    updateVideoMore();
    if (!list.length) {
      closeSwipeIn(box);
      listStores.set(box, new Map());
      box.replaceChildren(
        htmlToNode(`<div class="empty">
        <svg viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="18" height="14" rx="3" stroke="currentColor" stroke-width="1.6"/><path d="M10 9.5v5l4.5-2.5z" stroke="currentColor" stroke-width="1.6"/></svg>
        <div>没有符合条件的视频</div>
      </div>`)
      );
      return;
    }
    const store = mountList(box, list, {
      keyOf: (v) => v.id,
      sigOf: videoSig,
      build: videoHtml,
      carry: ['.thumb img']
    });
    keepSwipeAfterRender(box, store);
    // 录制中的场次大小/时长一直在变，只就地改文字，不重建卡片（重建才会闪）。
    // 并且只在文字真的变了才写：以前每 5 秒给每张可见卡片都重写一遍 innerHTML。
    for (const v of list) {
      const entry = store.get(v.id);
      if (!entry) continue;
      const node = entry.node;
      const dur = videoDurText(v);
      if (node._dur !== dur) {
        node._dur = dur;
        if (!node._durEl) node._durEl = node.querySelector('.dur');
        if (node._durEl) node._durEl.textContent = dur;
      }
      const meta = videoMetaHtml(v);
      if (node._meta !== meta) {
        node._meta = meta;
        if (!node._metaEl) node._metaEl = node.querySelector('.video-meta');
        if (node._metaEl) node._metaEl.innerHTML = meta;
      }
    }
    observeThumbs();
  }

  function ensureVideoMoreButton() {
    let btn = $('#btnVideoMore');
    if (btn) return btn;
    btn = document.createElement('button');
    btn.id = 'btnVideoMore';
    btn.type = 'button';
    btn.className = 'btn ghost block';
    btn.style.marginTop = '12px';
    btn.hidden = true;
    const list = $('#videoList');
    if (list) list.insertAdjacentElement('afterend', btn);
    btn.addEventListener('click', async () => {
      if (btn._loading) return;
      btn._loading = true;
      btn.disabled = true;
      btn.textContent = '加载中…';
      try {
        await loadVideos(false, true);
      } finally {
        btn._loading = false;
        btn.disabled = false;
        updateVideoMore();
      }
    });
    return btn;
  }

  function updateVideoMore() {
    const btn = ensureVideoMoreButton();
    const loaded = state.videos.length;
    const total = state.videoTotal || loaded;
    btn.hidden = loaded >= total;
    if (!btn._loading) btn.textContent = `加载更多（已显示 ${loaded} / 共 ${total}）`;
  }

  function videoHtml(v) {
    const dur = videoDurText(v);
    const dl = `/media/raw/${v.id}?download=1${state.token ? '&token=' + encodeURIComponent(state.token) : ''}`;
    return `<div class="video ${v.recording ? 'recording' : ''}" data-id="${v.id}">
      <div class="swipe-actions">
        <a class="swipe-btn" href="${dl}" target="_blank" rel="noopener">下载</a>
      </div>
      <div class="swipe-body">
        <div class="thumb">
          <svg viewBox="0 0 24 24" fill="none"><path d="M10 9.5v5l4.5-2.5z" fill="currentColor"/></svg>
          <img data-src="/api/videos/${v.id}/thumb${state.token ? '?token=' + encodeURIComponent(state.token) : ''}" alt="">
          ${v.recording ? '<span class="live">录制中</span>' : v.fileCount > 1 ? `<span class="segs">${v.fileCount} 段</span>` : ''}
          <span class="dur">${esc(dur)}</span>
        </div>
        <div class="video-body">
          <div class="video-title">${esc(v.owner)} · ${esc(v.title || '无标题')}</div>
          <div class="video-sub">${v.kind === 'merged' ? '合并成品' : esc(v.platform)}${v.live && v.live.title ? ' · ' + esc(v.live.title) : ''}</div>
          <div class="video-meta">${videoMetaHtml(v)}</div>
        </div>
      </div>
    </div>`;
  }

  let thumbObserver = null;
  function observeThumbs() {
    // 只观察还没加载的封面：已经加载完的不用再盯，轮询时少几百次 observe。
    // 每次都先 disconnect，避免被筛掉的卡片一直被 observer 引用着。
    const pending = $$('#videoList img[data-src]:not([src])');
    if (thumbObserver) {
      thumbObserver.disconnect();
      thumbObserver = null;
    }
    if (!pending.length) return;
    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const img = e.target;
          thumbObserver.unobserve(img);
          if (img.dataset.src) {
            img.onload = () => {
              const sib = img.parentElement.querySelector('svg');
              if (sib) sib.remove();
            };
            img.onerror = () => img.remove();
            img.src = img.dataset.src;
          }
        }
      },
      { rootMargin: '260px' }
    );
    pending.forEach((img) => thumbObserver.observe(img));
  }

  // ---------- 播放器 ----------
  function destroyPlayer() {
    if (state.hlsWatchdog) {
      clearInterval(state.hlsWatchdog);
      state.hlsWatchdog = null;
    }
    if (state.hlsRetryTimer) {
      clearTimeout(state.hlsRetryTimer);
      state.hlsRetryTimer = null;
    }
    if (state.hlsTimeHook) {
      $('#player').removeEventListener('timeupdate', state.hlsTimeHook);
      state.hlsTimeHook = null;
    }
    if (state.hls) {
      try {
        state.hls.destroy();
      } catch (e) {
        /* ignore */
      }
      state.hls = null;
    }
    const v = $('#player');
    v.pause();
    v.removeAttribute('src');
    v.load();
    $('#playerStatus').hidden = true;
  }

  function setPlayerStatus(text, action) {
    const el = $('#playerStatus');
    el.textContent = '';
    if (!text) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    const msg = document.createElement('div');
    msg.textContent = text;
    el.appendChild(msg);
    if (action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn sm';
      btn.style.marginTop = '10px';
      btn.textContent = action.label;
      btn.addEventListener('click', action.onClick);
      el.appendChild(btn);
    }
  }

  // 转封装等待进度条：百分比 + 预计剩余。复用同一组 DOM，进度条宽度变化才有平滑过渡动画
  function setRemuxProgress(pg, sec) {
    const el = $('#playerStatus');
    let wrap = el.querySelector('.remux-progress');
    if (!wrap) {
      el.textContent = '';
      el.hidden = false;
      wrap = document.createElement('div');
      wrap.className = 'remux-progress';
      const msg = document.createElement('div');
      msg.className = 'remux-msg';
      const bar = document.createElement('div');
      bar.className = 'remux-bar';
      const fill = document.createElement('div');
      fill.className = 'remux-bar-fill';
      bar.appendChild(fill);
      const sub = document.createElement('div');
      sub.className = 'remux-sub';
      wrap.appendChild(msg);
      wrap.appendChild(bar);
      wrap.appendChild(sub);
      el.appendChild(wrap);
    }
    let eta = '';
    if (pg.etaSec != null) {
      eta = pg.etaSec < 60 ? `，预计还剩 ${pg.etaSec} 秒` : `，预计还剩约 ${Math.ceil(pg.etaSec / 60)} 分钟`;
    }
    wrap.querySelector('.remux-msg').textContent = `正在转封装 ${Math.floor(pg.percent)}%${eta}`;
    wrap.querySelector('.remux-bar-fill').style.width = Math.max(2, Math.min(100, pg.percent)) + '%';
    wrap.querySelector('.remux-sub').textContent = `已等待 ${sec} 秒，转完自动开播`;
  }

  // 直播断流重接计数 / 跟录卡死重试计数 / 解码错误自救的时间戳（playUrl 与 playMode 共用）
  let liveRetry = 0;
  let followRetry = 0;
  let mediaRecoverAt = 0;

  function resetPlaybackRetries() {
    liveRetry = 0;
    followRetry = 0;
    state.vodRetry = 0;
  }

  // 从直播间卡片直接看直播（state.playingId 为空，只有 liveRoomId）。
  // 独立出来给断流重连复用；resetRetries 只由用户主动进入/手动重试时传 true。
  async function playRoomLive(roomId, { resetRetries = false } = {}) {
    const seq = ++state.playerSeq;
    state.playerMode = 'live';
    state.playingId = null;
    state.liveRoomId = roomId;
    if (resetRetries) resetPlaybackRetries();
    setPlayerStatus('正在接直播流…');
    try {
      const res = await api(`/api/rooms/${roomId}/live`, { method: 'POST' });
      if (seq !== state.playerSeq || $('#sheetPlayer').hidden) return;
      setPlayerStatus('');
      playUrl(res.url, { hls: true });
    } catch (e) {
      if (seq !== state.playerSeq) return;
      setPlayerStatus('接直播流失败：' + e.message, {
        label: '重试',
        onClick: () => playRoomLive(roomId, { resetRetries: true })
      });
    }
  }

  // 直播流断了（主播下播 / CDN 断流 / 转流进程退出）的重接：重新要流地址起一路新的。
  // 要不到地址（已下播）时 playMode('live') 会自动改跟录，不会把用户晾在黑屏上。
  function reconnectLive() {
    if (state.playerMode !== 'live') return;
    const retry = () => {
      if (state.playerMode !== 'live') return;
      if (state.playingId) return playMode('live', state.playingId);
      if (state.liveRoomId) return playRoomLive(state.liveRoomId);
    };
    if (liveRetry < 3) {
      liveRetry++;
      setPlayerStatus(`直播流断了，正在重接（${liveRetry}/3）…`);
      const seqAt = state.playerSeq;
      setTimeout(() => {
        // 等待期间用户切了片源/模式或关了播放器，就别再重连旧流了
        if (state.playerSeq !== seqAt) return;
        retry();
      }, 1200);
    } else {
      setPlayerStatus('直播流接不上了，可点上方「跟录」或「看已录部分」', {
        label: '重接直播流',
        onClick: () => {
          liveRetry = 0;
          retry();
        }
      });
    }
  }

  function playUrl(url, { hls = false } = {}) {
    const v = $('#player');
    destroyPlayer();
    if (hls && window.Hls && window.Hls.isSupported()) {
      // 延迟和抗卡顿的取舍：
      // 分片实际约 1.9 秒（-c copy 只能切在关键帧上），所以 liveSyncDurationCount 从 2 降到 1，
      // 起播少攒一片；缓冲上限从 5 秒提到 15 秒，Wi-Fi 抖一下不至于立刻卡住。
      const h = new window.Hls({
        lowLatencyMode: false,
        enableWorker: true,
        backBufferLength: 30,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 8,
        maxBufferLength: 15,
        maxMaxBufferLength: 30,
        manifestLoadingTimeOut: 8000,
        manifestLoadingMaxRetry: 3,
        manifestLoadingRetryDelay: 500
      });
      h.loadSource(url);
      h.attachMedia(v);
      let netRetry = 0;
      h.on(window.Hls.Events.MANIFEST_PARSED, () => {
        netRetry = 0;
        if (state.hlsRetryTimer) {
          clearTimeout(state.hlsRetryTimer);
          state.hlsRetryTimer = null;
        }
        setPlayerStatus('');
      });
      h.on(window.Hls.Events.ERROR, (_, data) => {
        if (!data.fatal) return;
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
          // 直播流断了（主播下播 / CDN 断流）时 ffmpeg 已退出、播放列表永久停更，
          // 原地 startLoad 重试一万次也等不到新分片：手机上是卡几秒然后「播放失败」。
          // 重新要一次流地址重接；要不到（已下播）playMode 会自动改跟录。
          if (state.playerMode === 'live') {
            reconnectLive();
            return;
          }
          // 跟录/回放：推流进程结束后服务端会返回 503，原地 startLoad 会无限重试。
          // 这里限制自动重试次数，超过后给用户一个明确的重试入口。
          if (netRetry < 3) {
            netRetry++;
            setPlayerStatus(`播放列表中断，正在重试（${netRetry}/3）…`);
            if (state.hlsRetryTimer) clearTimeout(state.hlsRetryTimer);
            state.hlsRetryTimer = setTimeout(() => {
              state.hlsRetryTimer = null;
              if (state.hls !== h || state.playerMode === 'live') return;
              h.startLoad();
            }, 600 * netRetry);
          } else {
            setPlayerStatus('播放列表中断，已停止自动重试', {
              label: '重试',
              onClick: () => playMode(state.playerMode, state.playingId, { resetRetries: true })
            });
          }
          return;
        }
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
          // 解码错误先自救一次；短时间内反复出错就别无限 recover，给用户一个重试入口
          const now = Date.now();
          if (now - mediaRecoverAt > 5000) {
            mediaRecoverAt = now;
            h.recoverMediaError();
          } else {
            setPlayerStatus('播放出错：' + (data.details || '解码错误'), {
              label: '重试',
              onClick: () => playMode(state.playerMode, state.playingId, { resetRetries: true })
            });
          }
          return;
        }
        setPlayerStatus('播放出错：' + (data.details || '未知错误'));
      });
      // 卡死看门狗：转流进程退出后播放列表还在（200 但不再更新），hls.js 不报致命错，
      // 只是永远等不到新分片——画面停住、手机浏览器过一会儿自己弹「播放失败」。
      // 所以直接看播放进度：8 秒不往前走就按断流处理（直播重接 / 跟录重跟）。
      let lastAdvance = Date.now();
      let hadPlayback = false;
      state.hlsTimeHook = () => {
        lastAdvance = Date.now();
        if (v.currentTime > 0 && !hadPlayback) {
          hadPlayback = true;
          // 真的走出画面了才清零重试计数：自动重接也走 playMode，
          // 若在 playMode 里清零，3 次上限就永远数不满、变成无限重接
          liveRetry = 0;
          followRetry = 0;
          state.vodRetry = 0;
        }
      };
      v.addEventListener('timeupdate', state.hlsTimeHook);
      state.hlsWatchdog = setInterval(() => {
        // 起播缓冲阶段（还没走出第一帧）不算卡死，否则会把刚起的好流反复重接
        if (!hadPlayback || v.paused || v.ended) {
          lastAdvance = Date.now();
          return;
        }
        if (Date.now() - lastAdvance < 8000) return;
        lastAdvance = Date.now();
        if (state.playerMode === 'live') reconnectLive();
        else if (state.playerMode === 'follow') {
          const cur = state.videos.find((x) => x.id === state.playingId);
          if (cur && !cur.recording) {
            // 录制已结束：跟录读到文件尾就没了，改看已录部分，别从头循环重跟
            setPlayerStatus('录制已结束，改看已录部分');
            playMode('vod', state.playingId);
          } else if (followRetry < 3) {
            followRetry++;
            setPlayerStatus(`跟读卡住了，重新跟（${followRetry}/3）…`);
            playMode('follow', state.playingId);
          } else {
            setPlayerStatus('跟录反复卡住：点上方「跟录」重试，或刷新页面', {
              label: '重试跟录',
              onClick: () => {
                followRetry = 0;
                playMode('follow', state.playingId);
              }
            });
          }
        } else if (state.playerMode === 'vod' && (state.vodRetry = (state.vodRetry || 0) + 1) <= 2) {
          // 已录部分卡死（旧后端会把正在播的成品换掉）：重拉一次播放地址兜底
          setPlayerStatus('播放卡住，自动重试…');
          playMode('vod', state.playingId);
        }
      }, 2000);
      state.hls = h;
    } else {
      v.src = url;
    }
    // 转封装/取流都是异步的，等了几秒后浏览器可能已经收回“用户手势”，
    // 这时 play() 会被拒绝（尤其手机 Safari），视频停在黑屏。这里不能吞掉错误，
    // 而是给一个明确的“点击播放”按钮。
    const seqAt = state.playerSeq;
    const playPromise = v.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err) => {
        if (err && err.name === 'AbortError') return;
        if (seqAt !== state.playerSeq || $('#sheetPlayer').hidden) return;
        const blocked = err && err.name === 'NotAllowedError';
        setPlayerStatus(blocked ? '浏览器阻止了自动播放' : '播放启动失败，点按钮重试', {
          label: '点击播放',
          onClick: () => {
            setPlayerStatus('');
            v.play().catch(() => {});
          }
        });
      });
    }
  }

  // 5) 播放器入场：按封面定横竖（高度一开始就是终态），再做一次纯淡入。
  //    不做 transform 位移/缩放：那会让视频区在动画期间（或动画卡住时）盖住按钮行。
  //    精简模式 / 找不到缩略图就走原来的 slideUp。
  function growFromThumb(card) {
    const box = $('#sheetPlayer .player-box');
    if (state.fx === 'lite' || !card || !box) return;
    const thumb = card.querySelector('.thumb');
    if (!thumb) return;
    // 面板先改成淡入：没有 slideUp 的位移
    const panel = box.closest('.sheet-panel');
    if (panel) panel.classList.add('from-thumb');
    // 竖屏视频的播放区要比 16:9 高。封面是按原比例缩放的（scale=480:-2），
    // 所以点的时候就能从封面读出横竖，播放区高度从一开始就定死，不会等视频加载完再跳一下。
    const img = thumb.querySelector('img');
    const portrait = !!(img && img.naturalWidth && img.naturalHeight > img.naturalWidth * 1.05);
    box.classList.toggle('portrait', portrait);
    // 入场只淡入、不做 transform 位移：位移会让视频区在动画期间盖住下面的按钮行
    box.classList.remove('grow');
    void box.offsetWidth; // 一次强制布局，让动画从起始态重新开始
    box.classList.add('grow');
  }

  async function openPlayer(id, card) {
    const v = state.videos.find((x) => x.id === id);
    if (!v) return;
    state.playingId = id;
    state.liveRoomId = null;
    $('#playerTitle').textContent = `${v.owner} · ${v.title || '无标题'}`;
    $('#sheetPlayer').hidden = false;
    syncSheetLock();

    const modes = [];
    if (v.recording) {
      modes.push(`<button class="btn primary sm" data-mode="live" data-id="${v.id}">实时直播</button>`);
      modes.push(`<button class="btn ghost sm" data-mode="follow" data-id="${v.id}">跟录（读文件）</button>`);
      modes.push(`<button class="btn ghost sm" data-mode="vod" data-id="${v.id}">看已录部分</button>`);
    } else {
      modes.push(`<button class="btn primary sm" data-mode="vod" data-id="${v.id}">播放</button>`);
    }
    modes.push(`<a class="btn ghost sm" href="/media/raw/${v.id}?download=1${state.token ? '&token=' + encodeURIComponent(state.token) : ''}" target="_blank" rel="noopener">${v.fileCount > 1 ? '下载第 1 段' : '下载原片'}</a>`);
    $('#playerModes').innerHTML = modes.join('');

    const meta = [];
    meta.push(`开播时间：<b>${fmtTime(v.startMs, true)}</b>`);
    if (v.durationSec) meta.push(`时长：<b>${fmtDuration(v.durationSec)}</b>`);
    if (v.recordedSec && v.durationSec && v.durationSec - v.recordedSec > 300 && !v.recording) {
      meta.push(`真正录到：<b>${fmtDuration(v.recordedSec)}</b>（中间断流没录上的不算）`);
    }
    meta.push(`文件：<b>${v.fileCount}</b> 个，共 <b>${fmtBytes(v.totalSize)}</b>`);
    if (v.live) {
      if (v.live.liveId) meta.push(`直播 ID：<b>${esc(v.live.liveId)}</b>`);
      if (v.live.danmaNum != null) meta.push(`弹幕：<b>${v.live.danmaNum}</b>`);
    }
    if (v.recording) meta.push(`<span style="color:var(--accent)">这场还在录制中，“跟录”会从文件开头按实时速度跟着看。</span>`);
    if (v.fileCount > 1 && Array.isArray(v.files)) {
      const rows = v.files
        .map(
          (f, i) => `<div class="seg-item">
            <span class="seg-time">${fmtClock(f.startMs)}</span>
            <span class="seg-name">第 ${i + 1} 段</span>
            <span class="seg-size">${fmtBytes(f.size)}</span>
            <a class="seg-dl" href="/media/raw/${v.id}?file=${i}&download=1${state.token ? '&token=' + encodeURIComponent(state.token) : ''}" target="_blank" rel="noopener">下载</a>
          </div>`
        )
        .join('');
      meta.push(`<details class="seg-box"><summary>这一场共 ${v.fileCount} 段，点开看分段</summary><div class="seg-list">${rows}</div></details>`);
    }
    $('#playerMeta').innerHTML = meta.join('<br>');
    // 弹层 DOM 是复用的：上次滚到哪这次还停在哪，会把按钮行顶出可视区，开层先归零
    $('#sheetPlayer .sheet-body').scrollTop = 0;
    // 内容都填完、面板高度定了再量位置，否则量到的是「还没撑开」的面板
    growFromThumb(card);

    await playMode(v.recording ? 'live' : 'vod', id, { resetRetries: true });
  }

  async function playMode(mode, id, { resetRetries = false } = {}) {
    const v = state.videos.find((x) => x.id === id);
    if (!v) return;
    // 每次切换播放模式都发一个新的序号；所有 await 回来后都要确认自己
    // 仍是最新一次播放请求，避免旧请求（如慢速转封装轮询）把新播放覆盖掉。
    const seq = ++state.playerSeq;
    state.playerMode = mode;
    state.playingId = id;
    state.liveRoomId = null;
    if (resetRetries) resetPlaybackRetries();
    $$('#playerModes .btn').forEach((b) => b.classList.toggle('primary', b.dataset.mode === mode));

    if (mode === 'live') {
      const room = state.rooms.find((r) => r.owner === v.owner || r.name === v.owner);
      if (!room || !room.living) {
        // 录制中：宁可跟文件读，也别掉进「整场转 MP4」那条慢路
        if (v.recording) {
          setPlayerStatus(room ? '主播已下播，改跟录制文件看' : '找不到直播间，改跟录制文件看');
          return playMode('follow', id);
        }
        if (!room) {
          setPlayerStatus('找不到对应的直播间，先看已录部分');
          return playMode('vod', id);
        }
        setPlayerStatus('主播现在没在直播，先看已录部分');
        return playMode('vod', id);
      }
      state.liveRoomId = room.id;
      setPlayerStatus('正在接直播流…');
      try {
        const r = await api(`/api/rooms/${room.id}/live`, { method: 'POST' });
        if (seq !== state.playerSeq || $('#sheetPlayer').hidden) return;
        playUrl(r.url, { hls: true });
      } catch (e) {
        if (seq !== state.playerSeq) return;
        setPlayerStatus('接直播流失败：' + e.message, {
          label: '重试',
          onClick: () => playMode('live', id, { resetRetries: true })
        });
      }
      return;
    }

    if (mode === 'follow') {
      setPlayerStatus('正在跟着文件读…');
      try {
        const r = await api(`/api/videos/${id}/follow`, { method: 'POST' });
        if (seq !== state.playerSeq || $('#sheetPlayer').hidden) return;
        // 以前这里硬等 2.5 秒再播（怕 m3u8 还没写出来被 404）。
        // 现在服务端会等到播放列表就绪再返回，所以直接播，状态在 MANIFEST_PARSED 时清掉。
        setPlayerStatus('正在准备分片…');
        playUrl(r.url, { hls: true });
      } catch (e) {
        if (seq !== state.playerSeq) return;
        setPlayerStatus('跟录失败：' + e.message, {
          label: '重试',
          onClick: () => playMode('follow', id, { resetRetries: true })
        });
      }
      return;
    }

    // vod：转封装成 MP4 再播
    setPlayerStatus('正在准备视频…');
    const started = Date.now();
    for (;;) {
      if (seq !== state.playerSeq || $('#sheetPlayer').hidden) return;
      try {
        const r = await api(`/api/videos/${id}/play`);
        if (seq !== state.playerSeq || $('#sheetPlayer').hidden) return;
        if (r.ready) {
          setPlayerStatus('');
          const sep = r.url.includes('?') ? '&' : '?';
          playUrl(r.url + (state.token ? sep + 'token=' + encodeURIComponent(state.token) : ''));
          return;
        }
        if (r.job && r.job.status === 'error') {
          // 服务端失败后会冷静 10 分钟，不会自己偷偷重转（以前是每次轮询都重来一遍，前端永远看不到错误）
          setPlayerStatus('转封装失败：' + (r.job.error || '未知错误'), {
            label: '重新转封装',
            onClick: async () => {
              setPlayerStatus('正在重新排队…');
              try {
                await api(`/api/videos/${id}/remux`, { method: 'POST' });
                if (seq !== state.playerSeq) return;
                playMode('vod', id, { resetRetries: true });
              } catch (e) {
                setPlayerStatus('重试失败：' + e.message);
              }
            }
          });
          return;
        }
        const sec = Math.round((Date.now() - started) / 1000);
        const pg = r.job && r.job.progress;
        if (pg && pg.percent != null) setRemuxProgress(pg, sec);
        else setPlayerStatus(`正在转封装成手机能播的 MP4…（${sec} 秒）`);
      } catch (e) {
        if (seq !== state.playerSeq) return;
        setPlayerStatus('准备失败：' + e.message);
        return;
      }
      await new Promise((r) => setTimeout(r, 1500));
      if (seq !== state.playerSeq || $('#sheetPlayer').hidden) return;
    }
  }

  // ---------- 直播间操作 ----------
  async function roomAction(act, id) {
    const r = state.rooms.find((x) => x.id === id);
    if (!r) return;
    try {
      if (act === 'live') {
        $('#playerTitle').textContent = `${r.name} · 实时直播`;
        $('#playerModes').innerHTML = '';
        $('#playerMeta').innerHTML = `直播间：<b>${esc(r.url || r.channelId)}</b>`;
        $('#sheetPlayer').hidden = false;
        syncSheetLock();
        await playRoomLive(id, { resetRetries: true });
        return;
      }
      if (act === 'start' || act === 'stop' || act === 'cut') {
        if (act === 'stop') {
          // 停止录制会收尾当前这一场，属于危险操作，先确认
          const ok = await confirmDialog('停止录制', `确定停止录制「${r.name}」吗？\n正在录的这一场会收尾保存。`, '停止录制');
          if (!ok) return;
        }
        await api(`/api/rooms/${id}/${act}`, { method: 'POST' });
        toast(act === 'start' ? '已开始录制' : act === 'stop' ? '已停止录制' : '已切割', 'ok');
        await loadRooms(true);
        return;
      }
      if (act === 'toggle') {
        await api(`/api/rooms/${id}`, { method: 'PUT', body: { autoCheck: !r.autoCheck } });
        toast(r.autoCheck ? '已暂停监控' : '已开启监控', 'ok');
        await loadRooms(true);
        return;
      }
      if (act === 'rename') {
        const name = prompt('备注名（留空则用主播名）：', r.remarks || '');
        if (name === null) return;
        await api(`/api/rooms/${id}`, { method: 'PUT', body: { remarks: name } });
        toast('已保存', 'ok');
        await loadRooms(true);
        return;
      }
      if (act === 'remove') {
        const ok = await confirmDialog('删除直播间', `确定把「${r.name}」从录播列表里删掉吗？\n（只删配置，已录的视频文件不受影响）`, '删除');
        if (!ok) return;
        await api(`/api/rooms/${id}`, { method: 'DELETE' });
        toast('已删除', 'ok');
        await loadRooms(true);
      }
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  // ---------- 快捷添加 ----------
  function parseInputs() {
    const raw = $('#addInput').value || '';
    const out = [];
    const seen = new Set();
    const add = (v) => {
      const s = String(v || '').trim().replace(/[).,;!?]+$/, '');
      if (!s) return;
      const k = s.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      out.push(s);
    };
    // 分享文案里通常混着“7.12 复制打开抖音……https://live.douyin.com/123”这类碎片：
    // 只要这一行有链接，就只取链接；没有链接的行才按房间号/自定义号处理。
    const urlRe = /(?:https?:\/\/[^\s，。；、"'<>]+|(?:[A-Za-z0-9-]+\.)+(?:com|cn|tv|net)\/[^\s，。；、"'<>]+)/gi;
    for (const line of raw.split(/\r?\n/)) {
      const urls = line.match(urlRe) || [];
      if (urls.length) {
        urls.forEach(add);
        continue;
      }
      for (const tok of line.split(/\s+/)) {
        // 跳过 7.12、2026-12-14 这类日期/版本碎片，避免误当房间号去识别
        if (/^[A-Za-z0-9_.-]+$/.test(tok) && !/^\d{1,4}[-.]\d{1,2}([-.]\d{1,2})?$/.test(tok)) add(tok);
      }
    }
    return out;
  }

  function normalizeInput(u) {
    // 只填房间号（数字，抖音也支持自定义号如 qian__1216）
    if (/^[A-Za-z0-9_.-]+$/.test(u)) return (PROVIDER_URL[state.addPlatform] || PROVIDER_URL.DouYin)(u);
    if (!/^https?:\/\//i.test(u) && /\./.test(u)) return `https://${u}`;
    return u;
  }

  // 输入去重后、拼成链接后可能再次重复（“123” 与 “https://live.douyin.com/123”），这里按最终 URL 去重。
  function normalizedInputs() {
    const out = [];
    const seen = new Set();
    for (const raw of parseInputs()) {
      const u = normalizeInput(raw);
      if (seen.has(u)) continue;
      seen.add(u);
      out.push(u);
    }
    return out;
  }

  async function doResolve() {
    const urls = normalizedInputs();
    if (!urls.length) return toast('先填房间号', 'err');
    const box = $('#resolveList');
    box.innerHTML = `<div class="skeleton" style="height:56px"></div>`;
    try {
      const { results } = await api('/api/rooms/resolve', { method: 'POST', body: { urls } });
      box.innerHTML = results
        .map((r) => {
          if (!r.ok) {
            return `<div class="resolve-item err"><div class="txt"><b>识别失败</b><span>${esc(r.input)}</span><span>${esc(r.error || '')}</span></div></div>`;
          }
          const info = r.info;
          return `<div class="resolve-item">
            ${info.avatar ? `<img src="${esc(info.avatar)}" referrerpolicy="no-referrer">` : '<img>'}
            <div class="txt"><b>${esc(info.owner || info.channelId)}</b><span>${esc(platformName(info.providerId))} · ${esc(info.channelId)}</span></div>
            ${r.exists ? '<span class="badge off">已在列表</span>' : '<span class="badge ok">可添加</span>'}
          </div>`;
        })
        .join('');
    } catch (e) {
      box.innerHTML = '';
      toast(e.message, 'err');
    }
  }

  async function doAdd() {
    const urls = normalizedInputs();
    if (!urls.length) return toast('先填房间号', 'err');
    const btn = $('#btnAddSubmit');
    btn.disabled = true;
    btn.textContent = '添加中…';
    try {
      const { results } = await api('/api/rooms', {
        method: 'POST',
        body: { urls, remarks: $('#addRemarks').value.trim(), autoCheck: $('#addAutoCheck').checked }
      });
      const ok = results.filter((r) => r.ok);
      const bad = results.filter((r) => !r.ok);
      if (ok.length) toast(`已添加 ${ok.length} 个直播间：${ok.map((r) => r.owner).join('、')}`, 'ok');
      if (bad.length) toast(bad.map((r) => r.error).join('；'), 'err');
      if (ok.length) {
        $('#addInput').value = '';
        $('#addRemarks').value = '';
        $('#resolveList').innerHTML = '';
        closeSheets();
        await loadRooms(true);
      }
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '添加';
    }
  }

  function closeSheets() {
    if (confirmCloser) confirmCloser(false);
    $$('.sheet').forEach((s) => (s.hidden = true));
    // 播放器面板的「从缩略图长出来」是一次性的：关掉就还原，下次正常上滑
    const panel = $('#sheetPlayer .sheet-panel');
    if (panel) panel.classList.remove('from-thumb');
    const box = $('#sheetPlayer .player-box');
    if (box) {
      box.classList.remove('grow');
      box.classList.remove('portrait');
    }
    destroyPlayer();
    state.playerSeq++;
    state.playingId = null;
    state.playerMode = null;
    state.liveRoomId = null;
    resetPlaybackRetries();
    syncSheetLock();
  }

  // ---------- 合并面板 ----------
  function mergePanelUrl() {
    // 设了口令时把 token 带过去：服务端校验后下发 cookie，再跳到 8081 反代。
    return state.token ? `/go/merger?token=${encodeURIComponent(state.token)}` : '/go/merger';
  }

  // ---------- 设置 ----------
  async function loadSettings() {
    try {
      state.config = await api('/api/config');
    } catch (e) {
      state.config = null;
    }
    const box = $('#lanList');
    const port = state.config ? state.config.port : 8080;
    const detail = (state.config && state.config.lanDetail) || [];
    const list = detail.length ? detail : ((state.config && state.config.lan) || []).map((ip) => ({ ip }));
    const kindLabel = { wifi: '无线网卡', wired: '有线网卡', hotspot: '电脑热点', virtual: '虚拟网卡', other: '网卡' };
    box.innerHTML = list.length
      ? list
          .map((d) => {
            const tag = d.primary
              ? '<em class="lan-tag ok">手机连这个</em>'
              : d.kind === 'virtual'
                ? '<em class="lan-tag off">手机连不上</em>'
                : d.kind === 'hotspot'
                  ? '<em class="lan-tag">手机连电脑热点时用</em>'
                  : '';
            return `<div class="lan-item"><span>http://${esc(d.ip)}:${port}</span>
            ${tag}<button class="btn ghost sm" data-copy="http://${esc(d.ip)}:${port}">复制</button></div>`;
          })
          .join('')
      : '<div class="hint">没找到局域网网卡</div>';

    const hls = await api('/api/hls').catch(() => ({ list: [] }));
    $('#hlsList').innerHTML = hls.list.length
      ? hls.list
          .map((s) => `<div class="lan-item"><span>${esc(s.label || s.key)}${s.alive ? '' : '（已结束）'}</span>
            <button class="btn ghost sm" data-stop="${esc(s.key)}">关掉</button></div>`)
          .join('')
      : '<div class="hint">现在没有实时推流</div>';

    $('#aboutBox').innerHTML = `
      <div>录制文件目录：<b>${esc((state.config && state.config.recordRoots.join('、')) || '-')}</b></div>
      <div>合并成品目录：<b>${esc((state.config && state.config.mergedDir) || '-')}</b></div>
      <div>转码工具：<b>${esc((state.config && state.config.ffmpeg) || '-')}</b></div>
      <div style="margin-top:8px">手机浏览器菜单里选「添加到主屏幕」，就能像 App 一样全屏打开。</div>`;
  }

  // ---------- 分段指示器 ----------
  // 指示条宽度 = 一列宽，移动靠 translateX(百分比)，所以点击时不用读布局。
  function setSegIndex(box, chip) {
    if (!box || !chip) return;
    const i = [...box.querySelectorAll('.chip')].indexOf(chip);
    if (i >= 0) box.style.setProperty('--i', i);
  }

  // ---------- 刷新 ----------
  // 顶栏按钮、设置页按钮、下拉刷新共用一套
  let loadbarTimer = 0;
  function setLoadbar(cls) {
    const el = $('#loadbar');
    if (!el) return;
    clearTimeout(loadbarTimer);
    el.className = cls ? `loadbar ${cls}` : 'loadbar';
  }
  async function refreshNow(btn) {
    if (btn) btn.classList.add('spin');
    setLoadbar('run');
    try {
      await Promise.all([loadOverview(), loadRooms(true), state.tab === 'videos' ? loadVideos(true) : Promise.resolve()]);
      toast('已刷新');
    } finally {
      if (btn) btn.classList.remove('spin');
      setLoadbar('done');
      loadbarTimer = setTimeout(() => setLoadbar(''), 480);
    }
  }

  // ---------- 手势 ----------
  // 1) 卡片左滑露出操作（房间：更多 / 删除；视频：下载）
  // 2) 列表顶部下拉刷新（仅手机）
  // 3) 弹层顶部下滑关闭
  // 三者都有等价按钮：⋯ 按钮 / 播放器里的下载 / 设置页的「立即刷新」 / 弹层关闭按钮。

  const SWIPE_OPEN = 144; // 露出宽度 = 两个按钮
  let swipe = null;
  let swipeRaf = 0;

  function setSwipeX(card, x) {
    const body = card.querySelector('.swipe-body');
    if (body) body.style.transform = x ? `translate3d(${x}px,0,0)` : '';
  }
  function closeSwipe() {
    if (!swipe) return;
    swipe.el.classList.remove('swiping', 'swipe-open');
    setSwipeX(swipe.el, 0);
    swipe = null;
  }
  // 轮询重渲染之后：
  //   节点原样复用 → 保持打开；
  //   同一张卡被重建（录制中卡片每轮都会因为大小/时长变化而重建）→ 把「已滑开」搬到新节点上；
  //   卡被筛掉或列表空了 → 复位，不留残余位移；
  //   另一张列表在重渲染 → 与本次滑开的卡无关，不动
  function keepSwipeAfterRender(box, store) {
    if (!swipe) return;
    const old = swipe.el;
    const entry = store && store.get(old.dataset.id);
    if (entry && entry.node && entry.node.isConnected) {
      // 同一张卡还在列表里：原样复用就保持，重建了就把「已滑开」搬到新节点上
      if (entry.node !== old) {
        old.classList.remove('swiping', 'swipe-open');
        setSwipeX(old, 0);
        swipe.el = entry.node;
        entry.node.classList.add('swipe-open');
        setSwipeX(entry.node, -SWIPE_OPEN);
      }
      return;
    }
    // 另一张列表在重渲染，与本次滑开的卡无关
    if (old.isConnected && old.parentElement !== box) return;
    // 被筛掉 / 列表空了：复位，不留残余位移
    closeSwipe();
  }
  function closeSwipeIn(box) {
    if (!swipe) return;
    if (swipe.el.isConnected && swipe.el.parentElement !== box) return;
    closeSwipe();
  }

  function onCardPointerDown(e) {
    if (e.pointerType === 'mouse') return; // 鼠标不启用，桌面上直接点按钮
    if (e.target.closest('.swipe-actions')) return;
    const card = e.target.closest('.room, .video');
    if (!card) return;
    if (swipe && swipe.el !== card) closeSwipe();
    swipe = {
      el: card,
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      dx: 0,
      x: 0,
      mode: '',
      open: card.classList.contains('swipe-open')
    };
  }
  function onCardPointerMove(e) {
    if (!swipe || e.pointerId !== swipe.id) return;
    const dx = e.clientX - swipe.x0;
    const dy = e.clientY - swipe.y0;
    swipe.dx = dx;
    if (!swipe.mode) {
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
      // 横向位移明显大于纵向才接管；纵向交给浏览器滚列表
      swipe.mode = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      if (swipe.mode !== 'x') {
        swipe = null;
        return;
      }
      swipe.el.classList.add('swiping');
    }
    const base = swipe.open ? -SWIPE_OPEN : 0;
    swipe.x = Math.max(-SWIPE_OPEN - 24, Math.min(0, base + dx));
    if (!swipeRaf) {
      swipeRaf = requestAnimationFrame(() => {
        swipeRaf = 0;
        if (swipe) setSwipeX(swipe.el, swipe.x);
      });
    }
  }
  function onCardPointerUp(e) {
    if (!swipe || e.pointerId !== swipe.id) return;
    const s = swipe;
    if (s.mode !== 'x') {
      if (!s.open) swipe = null; // 只是点了一下；开着的那张继续记着，等点击逻辑去关
      return;
    }
    s.el.classList.remove('swiping');
    const x = (s.open ? -SWIPE_OPEN : 0) + s.dx;
    if (x < -SWIPE_OPEN / 2.5) {
      s.el.classList.add('swipe-open');
      setSwipeX(s.el, -SWIPE_OPEN);
    } else {
      s.el.classList.remove('swipe-open');
      setSwipeX(s.el, 0);
      swipe = null;
    }
  }
  function onCardPointerCancel(e) {
    if (!swipe || e.pointerId !== swipe.id) return;
    const s = swipe;
    s.el.classList.remove('swiping');
    setSwipeX(s.el, s.open ? -SWIPE_OPEN : 0);
    if (!s.open) swipe = null;
  }

  // 点到别处就收起
  function onDocPointerDownCapture(e) {
    if (swipe && swipe.el.classList.contains('swipe-open') && !swipe.el.contains(e.target)) closeSwipe();
  }

  // ---- 下拉刷新（仅手机、仅页面在顶部）----
  const PULL_THRESHOLD = 70;
  let pull = null;
  let pullRaf = 0;
  const ptr = () => $('#ptr');

  function onPullStart(e) {
    if (!e.touches || e.touches.length !== 1) return;
    if (!window.matchMedia('(max-width: 480px)').matches) return;
    if (window.scrollY > 0) return;
    if (e.target.closest('.sheet')) return;
    const t = e.touches[0];
    pull = { id: t.identifier, y0: t.clientY, dy: 0, active: false };
  }
  function onPullMove(e) {
    if (!pull) return;
    let t = null;
    for (const c of e.changedTouches) if (c.identifier === pull.id) t = c;
    if (!t) return;
    const dy = t.clientY - pull.y0;
    if (dy <= 0) {
      if (!pull.active) pull = null;
      return;
    }
    if (!pull.active) {
      if (dy < 12) return;
      pull.active = true;
      const el = ptr();
      if (el) el.classList.add('dragging');
    }
    // 接管了这次下拉，就别让页面跟着橡皮筋
    if (e.cancelable) e.preventDefault();
    pull.dy = dy;
    if (!pullRaf) {
      pullRaf = requestAnimationFrame(() => {
        pullRaf = 0;
        if (!pull) return;
        const el = ptr();
        if (!el) return;
        const y = Math.min(90, pull.dy * 0.5);
        el.style.transform = `translate3d(0,${y}px,0) scale(${Math.min(1, 0.6 + pull.dy / 170)})`;
        el.style.opacity = String(Math.min(1, pull.dy / PULL_THRESHOLD));
        el.classList.toggle('ready', pull.dy >= PULL_THRESHOLD);
      });
    }
  }
  function onPullEnd() {
    if (!pull) return;
    const s = pull;
    pull = null;
    const el = ptr();
    if (!el || !s.active) return;
    el.classList.remove('dragging');
    if (s.dy >= PULL_THRESHOLD) {
      el.classList.add('loading');
      el.style.transform = 'translate3d(0,44px,0) scale(1)';
      el.style.opacity = '1';
      refreshNow().finally(() => {
        el.classList.remove('loading', 'ready');
        el.style.transform = '';
        el.style.opacity = '';
      });
    } else {
      el.classList.remove('ready');
      el.style.transform = '';
      el.style.opacity = '';
    }
  }

  // ---- 弹层下滑关闭（只在标题栏和把手上生效，不碰正文滚动和视频控件）----
  let sheetDrag = null;
  function onSheetPointerDown(e) {
    const head = e.target.closest('.sheet-head, .sheet-grab');
    if (!head || e.target.closest('button')) return;
    const panel = head.closest('.sheet-panel');
    const sheet = head.closest('.sheet');
    if (!panel || !sheet || sheet.hidden) return;
    if (Date.now() - sheetOpenedAt < 320) return; // 刚弹出来还在播入场动画，别抢
    sheetDrag = { panel, id: e.pointerId, y0: e.clientY, dy: 0, t0: Date.now() };
    panel.style.transition = 'none';
  }
  function onSheetPointerMove(e) {
    if (!sheetDrag || e.pointerId !== sheetDrag.id) return;
    sheetDrag.dy = Math.max(0, e.clientY - sheetDrag.y0);
    sheetDrag.panel.style.transform = sheetDrag.dy ? `translate3d(0,${sheetDrag.dy}px,0)` : '';
  }
  function onSheetPointerEnd(e) {
    if (!sheetDrag || (e.pointerId !== undefined && e.pointerId !== sheetDrag.id)) return;
    const s = sheetDrag;
    sheetDrag = null;
    s.panel.style.transition = '';
    s.panel.style.transform = '';
    const v = s.dy / Math.max(1, Date.now() - s.t0); // px/ms
    if (s.dy > 110 || (s.dy > 40 && v > 0.6)) closeSheets();
  }

  function bindGestures() {
    document.addEventListener('pointerdown', onDocPointerDownCapture, true);
    document.addEventListener('pointerdown', onCardPointerDown, { passive: true });
    document.addEventListener('pointerdown', onSheetPointerDown, { passive: true });
    document.addEventListener('pointermove', onCardPointerMove, { passive: true });
    document.addEventListener('pointermove', onSheetPointerMove, { passive: true });
    document.addEventListener('pointerup', onCardPointerUp, { passive: true });
    document.addEventListener('pointerup', onSheetPointerEnd, { passive: true });
    document.addEventListener('pointercancel', onCardPointerCancel, { passive: true });
    document.addEventListener('pointercancel', onSheetPointerEnd, { passive: true });
    // 下拉刷新要拦住页面滚动，所以 touchmove 不能是 passive；只有真在顶部下拉时才 preventDefault
    document.addEventListener('touchstart', onPullStart, { passive: true });
    document.addEventListener('touchmove', onPullMove, { passive: false });
    document.addEventListener('touchend', onPullEnd, { passive: true });
    document.addEventListener('touchcancel', onPullEnd, { passive: true });
  }

  // ---------- 动效档位 ----------
  // 「精简」= 关掉所有装饰性动效（背景漂移、呼吸、浮现…），功能完全一样。
  // 默认按设备判断：系统开了「减弱动态效果」、内存 ≤4G 或 CPU 线程 ≤4 时默认精简。
  const FX_KEY = 'dash_fx';
  function fxReduced() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }
  function fxDefault() {
    const lowMem = typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 4;
    const lowCpu = typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency <= 4;
    return fxReduced() || lowMem || lowCpu ? 'lite' : 'full';
  }
  function applyFx(v) {
    // 系统开了「减弱动态效果」就强制精简：系统设置优先于这里的选择
    const forced = fxReduced();
    const eff = forced ? 'lite' : v;
    state.fx = eff;
    document.documentElement.classList.toggle('fx-lite', eff === 'lite');
    $$('#optFx .seg-item').forEach((b) => {
      const on = b.dataset.fx === eff;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.disabled = forced && b.dataset.fx === 'full';
    });
    const hint = $('#optFxHint');
    if (hint) hint.hidden = !forced;
    // 切档位后总览数字要按新模式重写（滚动结构 / 纯文本），否则会留着上一种模式的 DOM
    ovCache.rec = ovCache.living = ovCache.disk = null;
    if (state.overview) renderOverview();
  }

  // ---------- 事件绑定 ----------
  function switchTab(tab) {
    state.tab = tab;
    $$('.tab').forEach((s) => (s.hidden = s.id !== `tab-${tab}`));
    $$('.tabbar-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    // 侧边栏指示条：每项等高，只改 --i，不用读布局
    const nav = $('#sideNav');
    if (nav) nav.style.setProperty('--i', Math.max(0, TABS.indexOf(tab)));
    if (tab === 'videos') loadVideos();
    if (tab === 'merge') {
      const f = $('#mergeFrame');
      if (!f.src || f.src === 'about:blank') f.src = mergePanelUrl();
    }
    if (tab === 'settings') loadSettings();
    // 同步 hash，方便 PWA 快捷方式（/#videos 等）和浏览器前进后退
    const wantHash = tab === 'rooms' ? '' : `#${tab}`;
    if ((location.hash || '') !== wantHash) {
      try {
        history.replaceState(null, '', location.pathname + location.search + wantHash);
      } catch (e) {
        /* 忽略 */
      }
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function bind() {
    $('#tabbar').addEventListener('click', (e) => {
      const b = e.target.closest('.tabbar-item');
      if (b) switchTab(b.dataset.tab);
    });

    // 刷新：顶栏已去掉，只剩设置页的「立即刷新」和手机下拉刷新
    const btnRefresh2 = $('#btnRefresh2');
    if (btnRefresh2) btnRefresh2.addEventListener('click', () => refreshNow(btnRefresh2));

    // 总览详情：默认收起，只留「正在录制」一行；用户展开过就记住
    const heroToggle = $('#heroToggle');
    const heroMore = $('#heroMore');
    const setHeroOpen = (open) => {
      heroToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      heroMore.hidden = !open;
      localStorage.setItem('dash_hero_open', open ? '1' : '0');
    };
    setHeroOpen(localStorage.getItem('dash_hero_open') === '1');
    heroToggle.addEventListener('click', () => {
      setHeroOpen(heroToggle.getAttribute('aria-expanded') !== 'true');
    });

    $('#roomSearch').addEventListener('input', (e) => {
      state.roomQuery = e.target.value;
      renderRooms();
    });
    let videoSearchTimer = 0;
    $('#videoSearch').addEventListener('input', (e) => {
      state.videoQuery = e.target.value;
      renderVideos();
      // 输入时先用已加载数据即时过滤，稍停再从服务端按条件重查（老视频也能搜到）
      clearTimeout(videoSearchTimer);
      videoSearchTimer = setTimeout(() => reloadVideos(), 250);
    });

    $('#roomChips').addEventListener('click', (e) => {
      const c = e.target.closest('.chip');
      if (!c) return;
      state.roomFilter = c.dataset.filter;
      $$('#roomChips .chip').forEach((x) => x.classList.toggle('active', x === c));
      setSegIndex($('#roomChips'), c);
      renderRooms();
    });

    $('#ownerChips').addEventListener('click', (e) => {
      const c = e.target.closest('.chip');
      if (!c) return;
      state.videoOwner = c.dataset.owner;
      renderOwners();
      reloadVideos();
    });

    $('#videoChips').addEventListener('click', (e) => {
      const c = e.target.closest('.chip');
      if (!c) return;
      state.videoKind = c.dataset.kind;
      $$('#videoChips .chip').forEach((x) => x.classList.toggle('active', x === c));
      setSegIndex($('#videoChips'), c);
      reloadVideos();
    });

    $('#btnVideoReload').addEventListener('click', async () => {
      await reloadVideos(true);
      toast('扫描完成');
    });

    $('#roomList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (b) {
        closeSwipe();
        roomAction(b.dataset.act, b.dataset.id);
        return;
      }
      const more = e.target.closest('[data-more]');
      if (more) {
        closeSwipe();
        openActions(more.dataset.more);
        return;
      }
      const card = e.target.closest('.room');
      if (!card) return;
      // 滑开状态下点卡片 = 先收起，不跳转
      if (card.classList.contains('swipe-open')) {
        closeSwipe();
        return;
      }
      // 点卡片空白处 → 看这个主播的视频
      gotoOwnerVideos(card.dataset.id);
    });

    $('#actionsList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      const id = b.dataset.id;
      $('#sheetActions').hidden = true;
      syncSheetLock();
      if (act === 'videos') gotoOwnerVideos(id);
      else roomAction(act, id);
    });

    $('#videoList').addEventListener('click', (e) => {
      if (e.target.closest('.swipe-actions')) return; // 下载链接自己处理
      const card = e.target.closest('.video');
      if (!card) return;
      if (card.classList.contains('swipe-open')) {
        closeSwipe();
        return;
      }
      openPlayer(card.dataset.id, card);
    });

    $('#playerModes').addEventListener('click', (e) => {
      const b = e.target.closest('[data-mode]');
      if (b) playMode(b.dataset.mode, b.dataset.id, { resetRetries: true });
    });

    // 添加直播间
    const openAdd = () => {
      $('#sheetAdd').hidden = false;
      syncSheetLock();
      setTimeout(() => $('#addInput').focus(), 60);
    };
    const setAddPlatform = (p) => {
      if (!PROVIDER_URL[p]) p = 'DouYin';
      state.addPlatform = p;
      localStorage.setItem('dash_add_platform', p);
      $$('#addPlatform .chip').forEach((x) => x.classList.toggle('active', x.dataset.provider === p));
    };
    setAddPlatform(state.addPlatform);
    $('#addPlatform').addEventListener('click', (e) => {
      const c = e.target.closest('.chip');
      if (c) setAddPlatform(c.dataset.provider);
    });
    $('#btnAddRoom').addEventListener('click', openAdd);
    $('#btnResolve').addEventListener('click', doResolve);
    $('#btnAddSubmit').addEventListener('click', doAdd);
    $('#btnPaste').addEventListener('click', async () => {
      try {
        const text = await navigator.clipboard.readText();
        if (text) {
          const el = $('#addInput');
          el.value = el.value ? el.value + '\n' + text : text;
        }
      } catch (e) {
        toast('浏览器不让读剪贴板，手动粘贴吧', 'err');
      }
    });
    $('#addInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) doAdd();
    });

    // 关闭弹层
    document.addEventListener('click', (e) => {
      if (e.target.closest('[data-close], .sheet-backdrop')) closeSheets();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeSheets();
    });

    // 设置
    $('#optNotify').checked = localStorage.getItem('dash_notify') !== '0';
    $('#optNotify').addEventListener('change', (e) => {
      localStorage.setItem('dash_notify', e.target.checked ? '1' : '0');
      toast(e.target.checked ? '已开启开播提醒' : '已关闭开播提醒');
    });
    $('#optAuto').checked = localStorage.getItem('dash_auto') !== '0';
    $('#optAuto').addEventListener('change', (e) => {
      localStorage.setItem('dash_auto', e.target.checked ? '1' : '0');
      toast(e.target.checked ? '已开启自动刷新' : '已关闭自动刷新');
    });

    $('#optFx').addEventListener('click', (e) => {
      const b = e.target.closest('.seg-item');
      if (!b || b.disabled) return;
      localStorage.setItem(FX_KEY, b.dataset.fx);
      applyFx(b.dataset.fx);
      toast(b.dataset.fx === 'lite' ? '已切到精简动效' : '已切到完整动效');
    });

    document.addEventListener('click', async (e) => {
      const copy = e.target.closest('[data-copy]');
      if (copy) {
        try {
          await navigator.clipboard.writeText(copy.dataset.copy);
          toast('已复制：' + copy.dataset.copy, 'ok');
        } catch (err) {
          prompt('复制这个地址：', copy.dataset.copy);
        }
      }
      const stop = e.target.closest('[data-stop]');
      if (stop) {
        const key = stop.dataset.stop;
        try {
          await api(`/api/hls/${encodeURIComponent(key)}/stop`, { method: 'POST' });
          toast('已关掉');
        } catch (err) {
          toast(`关掉失败：${err.message}`, 'err');
        }
        loadSettings();
      }
    });
  }

  // ---------- 启动 ----------
  async function main() {
    const savedFx = localStorage.getItem(FX_KEY);
    applyFx(savedFx === 'full' || savedFx === 'lite' ? savedFx : fxDefault());
    // 系统里中途开关「减弱动态效果」也要跟着变
    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      const onMq = () => applyFx(localStorage.getItem(FX_KEY) || fxDefault());
      if (mq.addEventListener) mq.addEventListener('change', onMq);
    }
    bind();
    bindGestures();
    const initialTab = (location.hash || '').replace(/^#/, '');
    switchTab(TABS.includes(initialTab) ? initialTab : 'rooms');
    window.addEventListener('hashchange', () => {
      const tab = (location.hash || '').replace(/^#/, '');
      if (TABS.includes(tab)) switchTab(tab);
    });
    await Promise.all([loadOverview(), loadRooms()]);
    let pollBusy = false;
    setInterval(() => {
      if (localStorage.getItem('dash_auto') === '0') return;
      if (document.hidden) return;
      if (pollBusy) return;
      pollBusy = true;
      Promise.all([
        loadOverview(),
        loadRooms(),
        state.tab === 'videos' && !state.playingId ? loadVideos() : Promise.resolve()
      ]).finally(() => {
        pollBusy = false;
      });
    }, 5000);
  }

  main().then(() => {
    if (location.search.includes('debug')) {
      const de = document.documentElement;
      const wide = [...document.querySelectorAll('*')]
        .filter((el) => el.getBoundingClientRect().right > de.clientWidth + 1)
        .slice(0, 6)
        .map((el) => `${el.tagName}.${el.className}`.slice(0, 40));
      document.title = `sw=${de.scrollWidth} cw=${de.clientWidth} | ${wide.join(' , ')}`;
    }
  });
})();
