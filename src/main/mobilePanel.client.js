
let groups = [], selectedKeys = new Set();
let serverMergedFiles = [], uploadFileNames = [];
let uploadSelectedKeys = new Set();
let pollTimer = null, authToken = '', pollingActive = false;
let prevStatus = '';
let pollFailCount = 0;
let uploadShowAll = false;  // 待投稿列表是否展开全部

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 2500);
}

// HTML 转义（防止 XSS 攻击）
function escHtml(s) {
  if (!s) return '';
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function api(method, path, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json', 'X-Token': authToken } };
  if (body) opts.body = JSON.stringify(body);
  try {
    const res = await fetch(path, opts);
    const data = await res.json();
    if (res.status === 401 || (data && data.error === '未授权，请先登录')) {
      saveToken(''); showLogin();
      return null;
    }
    return data;
  } catch (e) { return null; }
}

// token 只保存在内存 + sessionStorage（本会话标签页内）；跨刷新持久登录由 HttpOnly Cookie 承担。
// 不在 URL hash / localStorage / 普通 Cookie 中保存任何凭据。
function saveToken(token) {
  authToken = token || '';
  try {
    if (authToken) sessionStorage.setItem('vmSessionToken', authToken);
    else sessionStorage.removeItem('vmSessionToken');
  } catch(e) { /* 隐私模式或禁用存储时忽略：token 仍保存在内存 authToken */ }
  // 清理旧版本遗留的明文 token 存储
  try { localStorage.removeItem('vmToken'); } catch(e) { /* localStorage 不可用时无需清理 */ }
  document.cookie = 'vmToken=;max-age=0;path=/';
  if (location.hash && location.hash.indexOf('token=') !== -1) {
    history.replaceState(null, '', location.pathname + location.search);
  }
}
function loadToken() {
  try { return sessionStorage.getItem('vmSessionToken') || ''; } catch(e) { return ''; }
}

// === 登录 ===
function showLogin() {
  stopPolling();
  stopRecorderLive();
  document.getElementById('loginPage').classList.remove('hidden');
  document.getElementById('mainPage').classList.add('hidden');
  document.getElementById('bottomBar').classList.add('hidden');
}
function showMain() {
  document.getElementById('loginPage').classList.add('hidden');
  document.getElementById('mainPage').classList.remove('hidden');
  document.getElementById('bottomBar').classList.remove('hidden');
  // 登录后默认进入「录制」tab（同时决定底部合并栏是否显示）
  switchTab('rooms');
  startRecorderEvents();
}
async function doLogin() {
  var pwdEl = document.getElementById('passwordInput');
  if (!pwdEl) { alert('错误：找不到密码输入框'); return; }
  var pwd = pwdEl.value;
  try {
    const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pwd }) });
    const data = await res.json();
    if (data.success) { pwdEl.value = ''; saveToken(data.token || ''); showMain(); updateStatus(); startPolling(); setTimeout(doScan, 300); }
    else { toast(data.error || '登录失败'); }
  } catch (e) { toast('连接失败'); }
}
// 自动登录
function enterPanel(token) {
  saveToken(token || '');
  showMain();
  updateStatus();
  startPolling();
  setTimeout(doScan, 300);
}
(function() {
  try { localStorage.removeItem('vmToken'); } catch(e) { /* localStorage 不可用时跳过旧 token 清理 */ }
  document.cookie = 'vmToken=;max-age=0;path=/';
  const saved = loadToken();
  // 服务端通过 X-Token 或 HttpOnly Cookie 校验随机 Session Token
  fetch('/api/auth-status', { headers: saved ? { 'X-Token': saved } : {} })
    .then(function(r) { return r.json(); })
    .then(function(d) {
      if (!d) { showLogin(); return; }
      if (d.needPassword === false || d.valid) { enterPanel(saved); return; }
      if (saved) saveToken('');
      showLogin();
    })
    .catch(function() { showLogin(); });
})();

// === Tab 切换（录制 / 录像 / 合并 / 投稿 / 设置） ===
function switchTab(tab) {
  var tabs = ['rooms','videos','groups','upload','settings'];
  if (tabs.indexOf(tab) === -1) tab = 'rooms';
  currentTab = tab;
  document.querySelectorAll('.tab').forEach(function(t, i) { t.classList.toggle('active', tabs[i] === tab); });
  document.getElementById('tabRooms').classList.toggle('hidden', tab !== 'rooms');
  document.getElementById('tabVideos').classList.toggle('hidden', tab !== 'videos');
  document.getElementById('tabGroups').classList.toggle('hidden', tab !== 'groups');
  document.getElementById('tabUpload').classList.toggle('hidden', tab !== 'upload');
  document.getElementById('tabSettings').classList.toggle('hidden', tab !== 'settings');
  // 底部扫描/合并操作栏只在「合并」tab 显示
  document.getElementById('bottomBar').style.display = tab === 'groups' ? 'flex' : 'none';
  if (tab === 'upload') loadMergedFiles();
  if (tab === 'settings') loadSettings();
  if (tab === 'rooms') {
    loadRecorderOverview();
    loadRecorderRooms(false);
    scheduleRecRoomsPoll();
  }
  if (tab === 'videos') loadRecorderVideos(false);
}

// === 状态更新（核心：增强版进度显示） ===
async function updateStatus() {
  try {
    const data = await api('GET', '/api/status');
    if (!data) return;
    const card = document.getElementById('statusCard');
    const el = document.getElementById('statusText');
    const detail = document.getElementById('statusDetail');
    const bar = document.getElementById('progressBar');
    const fill = document.getElementById('progressFill');
    const pctText = document.getElementById('progressText');
    const uploadArea = document.getElementById('uploadStatusArea');

    // 同步投稿文件名列表
    if (data.uploadFileNames) uploadFileNames = data.uploadFileNames;
    // 已移除 mergedBanner 更新

    // 状态显示
    card.className = 'card status-bar';
    if (data.status === 'idle') {
      if (prevStatus === 'merging' && data.mergedFilesCount > 0) {
        // 合并刚完成
        el.textContent = '合并完成！';
        detail.textContent = '已生成 ' + data.mergedFilesCount + ' 个文件，可以投稿';
        card.classList.add('status-done');
      } else if (prevStatus === 'uploading' && data.uploadDone) {
        el.textContent = '投稿完成！';
        detail.textContent = '视频已成功投稿到B站';
        card.classList.add('status-done');
        uploadArea.innerHTML = '<div class="upload-status done"><div class="title">投稿已完成</div><div class="files">' +
          uploadFileNames.map(f => '<div>' + escHtml(f) + '</div>').join('') + '</div></div>';
      } else {
        el.textContent = '空闲';
        detail.textContent = data.mergedFilesCount > 0 ? '已合并 ' + data.mergedFilesCount + ' 个文件待投稿' : '就绪';
        card.classList.add('status-idle');
      }
      bar.style.display = 'none';
      pctText.style.display = 'none';
      document.getElementById('scanBtn').disabled = false;
      if (data.status === 'idle' && prevStatus !== 'idle') {
        // 状态从忙碌变为空闲时给个提示
        if (prevStatus === 'merging') toast('合并完成！');
        if (prevStatus === 'uploading' && data.uploadDone) toast('投稿完成！');
      }
    }
    else if (data.status === 'scanning') {
      el.textContent = '扫描中...';
      detail.textContent = '正在扫描视频文件';
      card.classList.add('status-scanning');
      bar.style.display = 'block';
      fill.style.width = '50%';
      fill.classList.add('pulse');
      pctText.style.display = 'none';
    }
    else if (data.status === 'merging') {
      el.textContent = '合并中...';
      card.classList.add('status-merging');
      // 显示详细进度信息
      var taskInfo = data.currentMergeTask || '';
      if (data.mergeTotalTasks > 1 && data.mergeConcurrency > 1) {
        detail.textContent = taskInfo + ' · 并发 ' + data.mergeConcurrency;
      } else {
        detail.textContent = taskInfo;
      }
      bar.style.display = 'block';
      fill.style.width = data.mergePercent + '%';
      fill.classList.remove('pulse');
      pctText.style.display = 'block';
      pctText.textContent = data.mergePercent + '%';
      document.getElementById('scanBtn').disabled = true;
    }
    else if (data.status === 'uploading') {
      el.textContent = '投稿中...';
      card.classList.add('status-uploading');
      bar.style.display = 'none';
      pctText.style.display = 'none';
      if (data.uploadDone) {
        detail.textContent = '投稿已完成！';
        uploadArea.innerHTML = '<div class="upload-status done"><div class="title">投稿已完成</div><div class="files">' +
          uploadFileNames.map(f => '<div>' + escHtml(f) + '</div>').join('') + '</div></div>';
      } else {
        detail.textContent = '已打开B站投稿页面，等待插件处理...';
        uploadArea.innerHTML = '<div class="upload-status uploading"><div class="title pulse">等待投稿完成...</div><div class="files">' +
          uploadFileNames.map(f => '<div>' + escHtml(f) + '</div>').join('') + '</div></div>';
      }
      document.getElementById('scanBtn').disabled = true;
    }
    prevStatus = data.status;
    lastStatus = data.status; // 更新全局状态用于智能轮询

    // 底部按钮状态由 renderGroups 和 updateBatchBtn 管理
    pollFailCount = 0;
    var dbanner = document.getElementById('disconnectBanner');
    if (dbanner) dbanner.style.display = 'none';
  } catch (e) {
    pollFailCount++;
    var banner = document.getElementById('disconnectBanner');
    if (pollFailCount > 3 && banner) banner.style.display = 'block';
  }
}


// === 扫描 ===
async function doScan() {
  document.getElementById('scanBtn').disabled = true;
  toast('正在扫描...');
  try {
    const data = await api('POST', '/api/scan');
    if (!data) { toast('连接中断或请求失败，请检查电脑端状态'); return; }
    if (data.error) { toast(data.error); return; }
    groups = data.groups || []; selectedKeys.clear(); renderGroups(); updateBatchBtn();
    toast('扫描完成，共 ' + groups.length + ' 个分组');
  } catch (e) { toast('扫描失败'); } finally {
    document.getElementById('scanBtn').disabled = false;
  }
}

// === 分组渲染 ===
// 日期筛选状态：'all' 或 'YYYY-MM-DD'
var groupDateFilter = 'all';

function todayStr() {
  var d = new Date();
  var p = function(n) { return n < 10 ? '0' + n : '' + n; };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
// 2026-12-04 → 12-04（今天再加个标记）
function dateChipLabel(date) {
  if (!date || date === '未知日期') return '未知日期';
  var m = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return date;
  var label = m[2] + '-' + m[3];
  if (date === todayStr()) label += ' 今天';
  return label;
}
function groupDates() {
  var map = {};
  groups.forEach(function(g) {
    var d = g.date || '未知日期';
    if (!map[d]) map[d] = { date: d, count: 0 };
    map[d].count++;
  });
  var arr = Object.keys(map).map(function(k) { return map[k]; });
  arr.sort(function(a, b) {
    if (a.date === '未知日期') return 1;
    if (b.date === '未知日期') return -1;
    return b.date.localeCompare(a.date);
  });
  return arr;
}
function visibleGroups() {
  if (groupDateFilter === 'all') return groups;
  return groups.filter(function(g) { return (g.date || '未知日期') === groupDateFilter; });
}
function setDateFilter(date) {
  if (groupDateFilter === date) return;
  groupDateFilter = date;
  selectedKeys.clear();  // 切换日期后清空勾选，避免误合并看不见的分组
  renderGroups();
  updateBatchBtn();
}
function renderDateFilter() {
  var el = document.getElementById('dateFilter');
  var dates = groupDates();
  if (groups.length === 0) { el.innerHTML = ''; return; }
  // 当前筛选的日期已经不存在了（比如刚合并完），回到「全部」
  var exists = dates.some(function(d) { return d.date === groupDateFilter; });
  if (groupDateFilter !== 'all' && !exists) groupDateFilter = 'all';

  var html = '<div class="date-chip' + (groupDateFilter === 'all' ? ' active' : '') + '" data-date="all">全部<span class="cnt">' + groups.length + '</span></div>';
  html += dates.map(function(d) {
    return '<div class="date-chip' + (groupDateFilter === d.date ? ' active' : '') + '" data-date="' + escHtml(d.date) + '">' + escHtml(dateChipLabel(d.date)) + '<span class="cnt">' + d.count + '</span></div>';
  }).join('');
  el.innerHTML = html;
  el.onclick = function(e) {
    var chip = e.target && e.target.closest ? e.target.closest('.date-chip') : null;
    if (chip && el.contains(chip)) setDateFilter(chip.getAttribute('data-date'));
  };
}
// 已按日期筛选时，标题里的日期前缀就不重复显示了
function displayGroupName(g) {
  var name = g.folderName || '';
  if (groupDateFilter !== 'all' && g.date && name.indexOf(g.date) === 0) {
    name = name.slice(g.date.length).trim();
  }
  return name || g.folderName || '';
}

function renderGroups() {
  renderDateFilter();
  var el = document.getElementById('groupList');
  var list = visibleGroups();
  var countEl = document.getElementById('groupCount');
  var selectAllEl = document.getElementById('selectAllWrap');

  if (countEl) {
    countEl.textContent = groupDateFilter === 'all'
      ? '共 ' + groups.length + ' 组'
      : '筛选 ' + list.length + '/' + groups.length + ' 组';
  }
  if (selectAllEl) {
    var allChecked = list.length > 0 && list.every(function(g) { return selectedKeys.has(g.key); });
    selectAllEl.textContent = allChecked ? '取消全选' : '全选';
  }

  if (groups.length === 0) { el.innerHTML = '<div class="empty">没有发现可合并的视频</div>'; return; }
  if (list.length === 0) { el.innerHTML = '<div class="empty">这天没有待合并的分组</div>'; return; }

  el.innerHTML = list.map(function(g) {
    const sizeMB = (g.totalSize / 1024 / 1024).toFixed(0);
    const checked = selectedKeys.has(g.key) ? 'checked' : '';
    return '<div class="group-item">' +
      '<input type="checkbox" class="group-check" data-key="' + escHtml(g.key) + '" ' + checked + '>' +
      '<div class="group-info" data-key="' + escHtml(g.key) + '" style="cursor:pointer">' +
        '<div class="group-name">' + escHtml(displayGroupName(g)) + '</div>' +
        '<div class="group-meta">' + g.fileCount + ' 个文件 | ' + sizeMB + ' MB</div>' +
      '</div>' +
    '</div>';
  }).join('');
  // 事件委托：从 data-* 读取数据作为字符串参数，绝不拼进内联 JS
  el.onchange = function(e) {
    var cb = e.target;
    if (cb && cb.classList && cb.classList.contains('group-check')) {
      toggleSelect(cb.getAttribute('data-key'), cb.checked);
    }
  };
  el.onclick = function(e) {
    var info = e.target && e.target.closest ? e.target.closest('.group-info') : null;
    if (info && el.contains(info)) doMergeByKey(info.getAttribute('data-key'));
  };
}

function toggleSelect(key, checked) {
  if (checked) selectedKeys.add(key); else selectedKeys.delete(key);
  updateBatchBtn();
}
function toggleSelectAll() {
  var list = visibleGroups();
  var allChecked = list.length > 0 && list.every(function(g) { return selectedKeys.has(g.key); });
  list.forEach(function(g) {
    if (allChecked) selectedKeys.delete(g.key); else selectedKeys.add(g.key);
  });
  renderGroups(); updateBatchBtn();
}
function updateBatchBtn() {
  const hasSelection = selectedKeys.size > 0
  document.getElementById('batchMergeBtn').disabled = !hasSelection
  document.getElementById('mergeUploadBtn').disabled = !hasSelection
}

// === 合并 ===
async function doMergeByKey(key) {
  var g = null;
  for (var i = 0; i < groups.length; i++) { if (groups[i].key === key) { g = groups[i]; break; } }
  if (!g) return;
  if (!confirm('确定立即合并「' + (g.folderName || g.title || '该分组') + '」？共 ' + g.fileCount + ' 个片段，合并期间请保持连接')) return;
  toast('开始合并: ' + g.folderName);
  try {
    const data = await api('POST', '/api/merge', { groupKey: g.key });
    if (!data) { toast('连接中断，请到状态区确认电脑端合并进度'); return; }
    if (data.error) { toast(data.error); return; }
    groups = data.groups || []; selectedKeys.clear(); renderGroups(); updateBatchBtn();
    toast('合并完成！');
  } catch (e) { toast('合并失败'); }
}

async function doBatchMerge() {
  if (selectedKeys.size === 0) { toast('请先选择分组'); return; }
  if (!confirm('确定批量合并 ' + selectedKeys.size + ' 个分组？')) return;
  toast('开始批量合并...');
  try {
    const data = await api('POST', '/api/merge/batch', { groupKeys: Array.from(selectedKeys) });
    if (!data) { toast('连接中断，请到状态区确认电脑端合并进度'); return; }
    if (data.error) { toast(data.error); return; }
    groups = data.groups || []; selectedKeys.clear(); renderGroups(); updateBatchBtn();
    if (data.failedGroups && data.failedGroups.length > 0) {
      toast('合并完成，' + data.failedGroups.length + ' 个分组失败：' + data.failedGroups[0].folderName);
    } else {
      toast('批量合并完成！');
    }
  } catch (e) { toast('批量合并失败'); }
}

// 合并并跳转到投稿页
async function doMergeAndUpload() {
  if (selectedKeys.size === 0) { toast('请先选择分组'); return; }
  if (!confirm('确定合并 ' + selectedKeys.size + ' 个分组并投稿？')) return;

  // 记录合并前的文件名，作为兜底投稿的筛选依据
  await loadMergedFiles();
  var oldNames = new Set(serverMergedFiles.map(function(f) { return f.name; }));

  toast('正在合并...');
  try {
    // autoUpload：合并完成后由电脑端自己打开投稿页。
    // 这样即使手机中途锁屏/切后台导致这条请求断掉，电脑端也会照常投稿。
    const data = await api('POST', '/api/merge/batch', {
      groupKeys: Array.from(selectedKeys),
      autoUpload: true
    });

    // data 为 null = 请求在网络层断掉了（合并本身已在电脑端跑完，见下方兜底）
    if (!data) {
      toast('合并已完成，但连接中断，请到投稿页手动投稿');
      await loadMergedFiles();
      switchTab('upload');
      return;
    }
    if (data.error) { toast(data.error); return; }
    groups = data.groups || []; selectedKeys.clear(); renderGroups(); updateBatchBtn();

    // 合并完成后，重新加载已合并文件
    await loadMergedFiles();

    // 电脑端已自动投稿并打开投稿页
    if (data.uploaded) {
      toast('已打开B站投稿页面');
      switchTab('upload');
      return;
    }
    if (data.uploadError) {
      toast('合并完成，但投稿失败：' + data.uploadError);
      switchTab('upload');
      return;
    }

    // 兜底：电脑端没有自动投稿（旧版本），按本次新增文件手动投稿
    var newFiles = serverMergedFiles.filter(function(f) { return !oldNames.has(f.name); });
    if (newFiles.length === 0) { toast('合并完成，未发现新增文件'); switchTab('upload'); return; }

    toast('正在投稿 ' + newFiles.length + ' 个文件...');
    var uploadRes = await api('POST', '/api/upload', { fileNames: newFiles.map(function(f) { return f.name; }) });
    if (!uploadRes || uploadRes.error) { toast('合并完成，投稿失败，请到投稿页手动投稿'); switchTab('upload'); return; }
    toast('已打开B站投稿页面');
    switchTab('upload');
  } catch (e) { toast('操作失败'); }
}

// === 投稿（底部栏按钮：跳转到投稿Tab） ===
function doUpload() {
  switchTab('upload');
}

// === 投稿Tab：加载合并文件列表（扫描输出文件夹） ===
async function loadMergedFiles() {
  try {
    const data = await api('GET', '/api/merged-files');
    if (!data) return;
    serverMergedFiles = data.files || [];
    uploadSelectedKeys.clear();
    uploadShowAll = false;  // 重置折叠状态
    renderUploadList();
  } catch (e) { /* 待投稿列表读取失败时保持上屏内容，下一轮轮询会重试 */ }
}

function formatMtime(ms) {
  if (!ms) return '';
  var d = new Date(ms);
  var pad = function(n) { return n < 10 ? '0' + n : '' + n; };
  return (d.getMonth()+1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

// 从文件名提取显示名，兼容新旧两种格式：
// 新：95老阿姨_2026-07-09.mp4 → 95老阿姨 (2026-07-09)
// 旧：2026-07-09_95老阿姨_2026-07-10_135840_合并版.mp4 → 2026-07-09 95老阿姨
function formatUploadName(fileName) {
  // 新格式：Title_YYYY-MM-DD.mp4 或 Title_YYYY-MM-DD_HHMMSS.mp4（带场次开始时间）
  var m = fileName.match(/^(.+?)_(d{4}-d{2}-d{2})(?:_(d{2})(d{2})d{2})?.mp4$/i);
  if (m) {
    var timeSuffix = (m[3] && m[4]) ? ' ' + m[3] + ':' + m[4] : '';
    return m[1] + ' (' + m[2] + timeSuffix + ')';
  }
  // 旧格式：YYYY-MM-DD_Title_...
  m = fileName.match(/^(d{4}-d{2}-d{2})_(.+?)_/);
  if (m) return m[1] + ' ' + m[2];
  return fileName.replace(/.mp4$/i, '');
}

function renderUploadList() {
  var el = document.getElementById('uploadFileList');
  if (serverMergedFiles.length === 0) {
    el.innerHTML = '<div class="empty">暂无已合并文件，请先合并</div>';
    document.getElementById('uploadSelectedBtn').disabled = true;
    return;
  }

  var MAX_VISIBLE = 8;
  var total = serverMergedFiles.length;
  var showAll = uploadShowAll || total <= MAX_VISIBLE;
  var visibleFiles = showAll ? serverMergedFiles : serverMergedFiles.slice(0, MAX_VISIBLE);

  var html = visibleFiles.map(function(f, i) {
    var checked = uploadSelectedKeys.has(i) ? 'checked' : '';
    return '<div class="group-item">' +
      '<input type="checkbox" class="group-check" data-idx="' + i + '" ' + checked + '>' +
      '<div class="group-info"><div class="group-name">' + escHtml(formatUploadName(f.name)) + '</div><div class="group-meta">' + formatMtime(f.mtime) + '</div></div>' +
      '<span class="preview-btn" data-name="' + escHtml(f.name) + '" style="font-size:18px;padding:8px;cursor:pointer;flex-shrink:0" title="预览">▶️</span>' +
    '</div>';
  }).join('');

  // 超出限制时追加展开/收起按钮
  if (total > MAX_VISIBLE) {
    var remaining = total - MAX_VISIBLE;
    html += '<div class="upload-expand" onclick="toggleUploadExpand()">' +
      (uploadShowAll
        ? '▲ 收起列表'
        : '▼ 展开全部（还有 ' + remaining + ' 个文件）') +
      '</div>';
  }

  el.innerHTML = html;
  el.onchange = function(e) {
    var cb = e.target;
    if (cb && cb.classList && cb.classList.contains('group-check')) {
      toggleUploadSelect(Number(cb.getAttribute('data-idx')), cb.checked);
    }
  };
  el.onclick = function(e) {
    var btn = e.target && e.target.closest ? e.target.closest('.preview-btn') : null;
    if (btn && el.contains(btn)) openVideoPreview(btn.getAttribute('data-name'));
  };
  document.getElementById('uploadSelectedBtn').disabled = uploadSelectedKeys.size === 0;
}

function toggleUploadExpand() {
  uploadShowAll = !uploadShowAll;
  renderUploadList();
}

function openVideoPreview(name) {
  // 同源 video 标签自动携带 HttpOnly Cookie，不把 token 放进 URL
  var url = '/api/video-stream?name=' + encodeURIComponent(name);
  var overlay = document.getElementById('videoPlayerOverlay');
  var video = document.getElementById('videoPlayer');
  video.src = url;
  overlay.style.display = 'flex';
  document.body.style.overflow = 'hidden';
}
function closeVideoPreview() {
  var overlay = document.getElementById('videoPlayerOverlay');
  var video = document.getElementById('videoPlayer');
  video.pause();
  video.src = '';
  overlay.style.display = 'none';
  document.body.style.overflow = '';
}

function toggleUploadSelect(index, checked) {
  if (checked) uploadSelectedKeys.add(index); else uploadSelectedKeys.delete(index);
  document.getElementById('uploadSelectedBtn').disabled = uploadSelectedKeys.size === 0;
}

function toggleUploadSelectAll() {
  if (uploadSelectedKeys.size === serverMergedFiles.length) {
    uploadSelectedKeys.clear();
  } else {
    for (var i = 0; i < serverMergedFiles.length; i++) uploadSelectedKeys.add(i);
  }
  renderUploadList();
}

async function doUploadSelected() {
  if (uploadSelectedKeys.size === 0) { toast('请先选择文件'); return; }
  var names = [];
  uploadSelectedKeys.forEach(function(i) { names.push(serverMergedFiles[i].name); });
  if (!confirm('确定投稿 ' + names.length + ' 个文件？')) return;
  toast('正在投稿...');
  try {
    var data = await api('POST', '/api/upload', { fileNames: names });
    if (data && data.error) { toast(data.error); return; }
    toast('已打开B站投稿页面');
    uploadSelectedKeys.clear();
    await loadMergedFiles();
  } catch (e) { toast('投稿失败'); }
}

// === 设置 ===
async function loadSettings() {
  const el = document.getElementById('settingsContent');
  try {
    const data = await api('GET', '/api/config');
    if (!data || data.error) { el.innerHTML = '<div class="empty">设置加载失败，请重新打开设置页重试</div>'; return; }
    el.innerHTML =
      '<div class="setting-row"><label>扫描间隔(小时)</label><input type="number" id="cfgInterval" value="' + (data.maxIntervalHours || 2.5) + '" step="0.5" min="__CFG_INTERVAL_MIN__" max="__CFG_INTERVAL_MAX__"></div>' +
      '<div class="setting-row"><label>并发数</label><input type="number" id="cfgConcurrency" value="' + (data.concurrency || 3) + '" min="__CFG_CONC_MIN__" max="__CFG_CONC_MAX__"></div>' +
      '<div class="setting-row"><label>插件联动</label><select id="cfgPlugin"><option value="true" ' + (data.pluginLinkage ? 'selected' : '') + '>开</option><option value="false" ' + (!data.pluginLinkage ? 'selected' : '') + '>关</option></select></div>' +
      '<div class="setting-row"><label>自动打开文件夹</label><select id="cfgOpenFolder"><option value="true" ' + (data.autoOpenFolder ? 'selected' : '') + '>开</option><option value="false" ' + (!data.autoOpenFolder ? 'selected' : '') + '>关</option></select></div>' +
      '<div class="setting-row"><label>自动打开网站</label><select id="cfgOpenWeb"><option value="true" ' + (data.autoOpenWebsite ? 'selected' : '') + '>开</option><option value="false" ' + (!data.autoOpenWebsite ? 'selected' : '') + '>关</option></select></div>' +
      '<div class="setting-row"><label>投稿后关闭App</label><select id="cfgCloseApp"><option value="true" ' + (data.autoCloseApp ? 'selected' : '') + '>开</option><option value="false" ' + (!data.autoCloseApp ? 'selected' : '') + '>关</option></select></div>' +
      '<div class="setting-row"><label>后台运行</label><select id="cfgBackground"><option value="true" ' + (data.runInBackground ? 'selected' : '') + '>开</option><option value="false" ' + (!data.runInBackground ? 'selected' : '') + '>关</option></select></div>' +
      '<div style="margin-top:16px"><button class="btn btn-primary btn-block" onclick="saveSettings()">保存设置</button></div>';
  } catch (e) { /* 设置面板渲染失败时不阻断页面其他操作，下次进入设置页会重新加载 */ }
}

async function saveSettings() {
  try {
    const cfg = {
      maxIntervalHours: Math.min(__CFG_INTERVAL_MAX__, Math.max(__CFG_INTERVAL_MIN__, parseFloat(document.getElementById('cfgInterval').value) || 2.5)),
      concurrency: Math.min(__CFG_CONC_MAX__, Math.max(__CFG_CONC_MIN__, parseInt(document.getElementById('cfgConcurrency').value) || 3)),
      pluginLinkage: document.getElementById('cfgPlugin').value === 'true',
      autoOpenFolder: document.getElementById('cfgOpenFolder').value === 'true',
      autoOpenWebsite: document.getElementById('cfgOpenWeb').value === 'true',
      autoCloseApp: document.getElementById('cfgCloseApp').value === 'true',
      runInBackground: document.getElementById('cfgBackground').value === 'true'
    };
    const data = await api('POST', '/api/config', cfg);
    if (data && data.success) toast('设置已保存'); else toast('保存失败');
  } catch (e) { toast('保存失败'); }
}

// === 轮询（只在登录后运行；401/登出立即彻底停止，杜绝登录页 401 死循环） ===
var lastStatus = '';
function startPolling() {
  if (pollingActive) return;
  pollingActive = true;
  function poll() {
    if (!pollingActive) return;
    updateStatus().then(function() {
      if (!pollingActive) return;
      // 根据状态决定下次轮询间隔
      var interval = 1000; // 默认1秒
      if (lastStatus === 'idle') interval = 3000; // 空闲时3秒
      else if (lastStatus === 'uploading') interval = 2000; // 投稿中2秒
      pollTimer = setTimeout(poll, interval);
    });
  }
  poll();
}
function stopPolling() {
  pollingActive = false;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}
// 页面可见且已登录进入主面板时才恢复轮询（合并轮询 + 录播 SSE/兜底轮询）
document.addEventListener('visibilitychange', function() {
  var mainVisible = !document.getElementById('mainPage').classList.contains('hidden');
  if (!document.hidden && mainVisible) {
    startPolling();
    startRecorderEvents();
    if (currentTab === 'rooms') {
      loadRecorderOverview();
      loadRecorderRooms(true);
      scheduleRecRoomsPoll();
    } else if (currentTab === 'videos') {
      loadRecorderVideos(true);
    }
  } else if (document.hidden) {
    stopPolling();
    stopRecorderEvents();
    stopRecRoomsPoll();
  }
});

// ========================================================================
// 录播模块：录制房间管理（rooms）+ 录像回放（videos）
// 接口：/api/recorder/*（鉴权沿用 api() 的 X-Token / 同源 Cookie）
// ========================================================================
var currentTab = 'rooms';
var recOverview = null, recOverviewError = '';
var recRooms = [], recRoomsAt = 0, recRoomsLoading = false, recRoomsError = '';
var recRoomsFilter = 'all', recRoomsQuery = '', recRoomsSeq = 0;
var recBusyRooms = {};
var recRoomsPollTimer = null;
var recVideos = [], recVideosTotal = 0, recVideosStats = null, recVideosFilter = 'all';
var recVideosLoading = false, recVideosError = '', recVideosSeq = 0;
var recEventCtrl = null, recEventReconnectTimer = null, recEventDebounce = null, recEventConnected = false;
var recPlayerOpen = false, recPlayerCurrent = null, recPlayerReqSeq = 0, recPlayerPollTimer = null, recPlayerDeadline = 0;
var recAddPlatform = 'DouYin', recAddSubmitting = false;
var REC_PROVIDER_URLS = {
  DouYin: function(id) { return 'https://live.douyin.com/' + id; },
  Bilibili: function(id) { return 'https://live.bilibili.com/' + id; },
  HuYa: function(id) { return 'https://www.huya.com/' + id; },
  DouYu: function(id) { return 'https://www.douyu.com/' + id; }
};

// ---------- 通用格式化 ----------
function recPad2(n) { return n < 10 ? '0' + n : '' + n; }
function formatBytes(n) {
  if (typeof n === 'string') {
    var s = n.trim();
    if (!s) return '';
    if (!/^\d+(\.\d+)?$/.test(s)) return s; // 后端已格式化好的字符串直接返回
    n = parseFloat(s);
  }
  n = Number(n);
  if (!isFinite(n) || n <= 0) return '0 B';
  var units = ['B', 'KB', 'MB', 'GB', 'TB'];
  var i = 0;
  while (n >= 1024 && i < units.length - 1) { n = n / 1024; i++; }
  var text = i === 0 ? String(Math.round(n)) : (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
  return text + ' ' + units[i];
}
function formatDuration(sec) {
  var s = Number(sec);
  if (!isFinite(s) || s <= 0) return '';
  s = Math.round(s);
  var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  if (h > 0) return h + ':' + recPad2(m) + ':' + recPad2(r);
  return m + ':' + recPad2(r);
}
function formatDateTime(ms) {
  var n = Number(ms);
  if (!isFinite(n) || n <= 0) return '';
  var d = new Date(n);
  if (isNaN(d.getTime())) return '';
  var md = recPad2(d.getMonth() + 1) + '-' + recPad2(d.getDate()) + ' ' + recPad2(d.getHours()) + ':' + recPad2(d.getMinutes());
  return d.getFullYear() === new Date().getFullYear() ? md : d.getFullYear() + '-' + md;
}
function formatClock(ms) {
  var n = Number(ms);
  if (!isFinite(n) || n <= 0) return '';
  var d = new Date(n);
  if (isNaN(d.getTime())) return '';
  return recPad2(d.getHours()) + ':' + recPad2(d.getMinutes()) + ':' + recPad2(d.getSeconds());
}
function recSafeUrl(u) {
  var s = String(u || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s) || s.charAt(0) === '/') return s;
  return '';
}
function recPlatformMeta(obj) {
  var raw = String((obj && (obj.platform || obj.providerId || obj.provider)) || '').trim();
  var s = raw.toLowerCase();
  if (!s) return null;
  if (s.indexOf('bili') !== -1) return { label: 'B站', cls: 'plat-bilibili' };
  if (s.indexOf('huya') !== -1) return { label: '虎牙', cls: 'plat-huya' };
  if (s.indexOf('douyu') !== -1) return { label: '斗鱼', cls: 'plat-douyu' };
  if (s.indexOf('douyin') !== -1 || s.indexOf('dy') === 0) return { label: '抖音', cls: 'plat-douyin' };
  return { label: raw.slice(0, 6), cls: 'plat-douyin' };
}

// ---------- 概览 ----------
async function loadRecorderOverview() {
  try {
    var data = await api('GET', '/api/recorder/overview');
    if (!data) {
      if (!recOverview) { recOverviewError = '概览加载失败，请检查连接后重试'; renderRecOverview(); }
      return;
    }
    recOverview = data;
    recOverviewError = '';
    renderRecOverview();
  } catch (e) {
    if (!recOverview) { recOverviewError = '概览加载失败，请检查连接后重试'; renderRecOverview(); }
  }
}
function recNumText(v) { return (v === undefined || v === null || v === '') ? '-' : String(v); }
function recStatCard(num, label, cls) {
  return '<div class="rec-stat' + (cls ? ' ' + cls : '') + '"><div class="num">' + escHtml(String(num)) + '</div><div class="lbl">' + escHtml(String(label)) + '</div></div>';
}
function renderRecOverview() {
  var el = document.getElementById('recOverview');
  var errEl = document.getElementById('recOverviewError');
  if (!el || !errEl) return;
  var o = recOverview;
  var errMsg = recOverviewError || (o && (o.engineError || o.error)) || '';
  if (errMsg) {
    errEl.innerHTML = '<span>' + escHtml(String(errMsg)) + '</span><button class="btn btn-ghost" type="button" onclick="recRetryOverview()">重试</button>';
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
    errEl.innerHTML = '';
  }
  if (!o) { el.innerHTML = ''; return; }
  var r = o.rooms || {};
  var disk = o.disk || null;
  var diskFree = disk ? formatBytes(disk.free) : '';
  var usedPct = '-';
  if (disk && disk.usedPercent !== undefined && disk.usedPercent !== null) {
    var up = Number(disk.usedPercent);
    if (isFinite(up)) usedPct = Math.round(up) + '%';
  }
  var diskSub = disk ? ('已用 ' + usedPct + ' · 共 ' + formatBytes(disk.total)) : '磁盘信息不可用';
  var html = '';
  html += recStatCard(recNumText(r.total), '直播间', '');
  html += recStatCard(recNumText(r.living), '直播中', 'c-live');
  html += recStatCard(recNumText(r.recording), '录制中', 'c-rec');
  html += recStatCard(recNumText(r.monitoring), '监控中', 'c-watch');
  html += '<div class="rec-stat wide"><div><div class="lbl">磁盘剩余</div><div class="num">' + escHtml(diskFree || '-') + '</div></div><div class="sub">' + escHtml(diskSub) + '</div></div>';
  el.innerHTML = html;
}
function recRetryOverview() {
  recOverviewError = '';
  loadRecorderOverview();
  if (currentTab === 'rooms') loadRecorderRooms(false);
}

// ---------- 录制房间 ----------
async function loadRecorderRooms(silent, force) {
  var seq = ++recRoomsSeq;
  if (!silent) { recRoomsLoading = true; recRoomsError = ''; renderRecRooms(); }
  try {
    var url = '/api/recorder/rooms' + ((force || !silent) ? '?force=1' : '');
    var data = await api('GET', url);
    if (seq !== recRoomsSeq) return;
    if (!data) {
      if (!silent || recRooms.length === 0) {
        recRoomsLoading = false;
        if (!recRooms.length) recRoomsError = '加载失败，请检查连接后重试';
        renderRecRooms();
      }
      return;
    }
    if (data.error && !Array.isArray(data.list)) {
      recRoomsLoading = false;
      recRoomsError = String(data.error);
      renderRecRooms();
      return;
    }
    recRooms = Array.isArray(data.list) ? data.list : [];
    recRoomsError = data.error ? String(data.error) : '';
    recRoomsAt = data.at || Date.now();
    recRoomsLoading = false;
    renderRecRooms();
  } catch (e) {
    if (seq !== recRoomsSeq) return;
    recRoomsLoading = false;
    if (!silent || recRooms.length === 0) { recRoomsError = '加载失败，请检查连接后重试'; renderRecRooms(); }
  }
}
function recRetryRooms() { recOverviewError = ''; loadRecorderOverview(); loadRecorderRooms(false); }
function recRefreshRoomsAndOverview() {
  loadRecorderOverview();
  return loadRecorderRooms(true, true);
}
function findRecRoom(id) {
  for (var i = 0; i < recRooms.length; i++) { if (String(recRooms[i].id) === String(id)) return recRooms[i]; }
  return null;
}
function roomDisplayName(r) {
  return String(r.remarks || r.owner || r.name || r.title || r.channelId || r.id || '未命名直播间');
}
function roomStateInfo(r) {
  if (r.recording) return { text: '录制中', dot: 'dot-rec', cls: 'rst-rec' };
  if (r.living) return { text: '直播中', dot: 'dot-live', cls: 'rst-live' };
  if (!r.autoCheck) return { text: '未监控', dot: '', cls: '' };
  return { text: '空闲', dot: '', cls: '' };
}
function renderRecRoomsChips() {
  var el = document.getElementById('recRoomsChips');
  if (!el) return;
  var counts = { all: recRooms.length, recording: 0, living: 0, off: 0 };
  recRooms.forEach(function(r) { if (r.recording) counts.recording++; if (r.living) counts.living++; if (!r.autoCheck) counts.off++; });
  var defs = [
    ['all', '全部', counts.all],
    ['recording', '录制中', counts.recording],
    ['living', '直播中', counts.living],
    ['off', '未监控', counts.off]
  ];
  el.innerHTML = defs.map(function(d) {
    return '<div class="date-chip' + (recRoomsFilter === d[0] ? ' active' : '') + '" data-rec-filter="' + d[0] + '" onclick="setRecRoomsFilter(\'' + d[0] + '\')">' + d[1] + '<span class="cnt">' + d[2] + '</span></div>';
  }).join('');
}
function filteredRooms() {
  var q = recRoomsQuery;
  return recRooms.filter(function(r) {
    if (recRoomsFilter === 'recording' && !r.recording) return false;
    if (recRoomsFilter === 'living' && !r.living) return false;
    if (recRoomsFilter === 'off' && r.autoCheck) return false;
    if (q) {
      var hay = [r.name, r.owner, r.title, r.remarks, r.channelId].join(' ').toLowerCase();
      if (hay.indexOf(q) === -1) return false;
    }
    return true;
  });
}
function setRecRoomsFilter(f) {
  if (recRoomsFilter === f) return;
  recRoomsFilter = f;
  renderRecRooms();
}
function onRecRoomSearch(val) {
  recRoomsQuery = String(val || '').trim().toLowerCase();
  renderRecRooms();
}
function recFieldText(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'number') return v > 0 ? formatBytes(v) : '';
  return String(v).trim();
}
function renderRoomCard(r) {
  var id = String(r.id || '');
  var busy = !!recBusyRooms[id];
  var st = roomStateInfo(r);
  var plat = recPlatformMeta(r);
  var name = roomDisplayName(r);
  var avatar = recSafeUrl(r.avatar) || recSafeUrl(r.cover);
  var subParts = [];
  if (r.owner && String(r.owner) !== name) subParts.push(String(r.owner));
  if (r.name && String(r.name) !== name && String(r.name) !== String(r.owner || '')) subParts.push(String(r.name));
  if (r.channelId && String(r.channelId) !== name && subParts.indexOf(String(r.channelId)) === -1) subParts.push('#' + r.channelId);
  var metaHtml = '';
  var rt = typeof r.recordTime === 'number' ? formatDuration(r.recordTime) : recFieldText(r.recordTime);
  var rs = recFieldText(r.recordSize);
  var rr = recFieldText(r.recordRate);
  var rres = recFieldText(r.recordRes);
  [rt, rs, rr, rres].forEach(function(v) {
    if (v) metaHtml += '<span class="meta-pill">' + escHtml(String(v)) + '</span>';
  });
  var actions = '';
  var mainAct, mainCls, mainText;
  if (r.recording) { mainAct = 'stop'; mainCls = 'btn-danger'; mainText = busy ? '处理中…' : '停止录制'; }
  else { mainAct = 'start'; mainCls = 'btn-primary'; mainText = busy ? '处理中…' : '开始录制'; }
  var dis = (busy || !id) ? ' disabled' : '';
  actions += '<button class="btn ' + mainCls + ' btn-main" type="button" data-rec-act="' + mainAct + '" data-rec-id="' + escHtml(id) + '"' + dis + '>' + mainText + '</button>';
  if (r.recording) {
    actions += '<button class="btn btn-outline" type="button" data-rec-act="cut" data-rec-id="' + escHtml(id) + '"' + dis + '>切割</button>';
  }
  actions += '<button class="btn btn-outline btn-sm' + (r.autoCheck ? ' on' : '') + '" type="button" title="自动监控开关" data-rec-act="auto" data-rec-id="' + escHtml(id) + '"' + dis + '>监控：' + (r.autoCheck ? '开' : '关') + '</button>';
  actions += '<button class="btn btn-outline btn-sm" type="button" data-rec-act="remark" data-rec-id="' + escHtml(id) + '"' + (!id ? ' disabled' : '') + '>备注</button>';
  actions += '<button class="btn btn-danger-outline btn-sm" type="button" data-rec-act="delete" data-rec-id="' + escHtml(id) + '"' + dis + '>删除</button>';
  var titleLine = (r.title && String(r.title) !== name) ? '<div class="room-title">' + escHtml(String(r.title)) + '</div>' : '';
  return '<div class="room-card">' +
    '<div class="room-head">' +
      '<div class="room-avatar"><span>📺</span>' + (avatar ? '<img src="' + escHtml(avatar) + '" alt="" loading="lazy" onerror="this.remove()">' : '') + '</div>' +
      '<div class="room-main">' +
        '<div class="room-name-row"><div class="room-name">' + escHtml(name) + '</div>' + (plat ? '<span class="plat-tag ' + plat.cls + '">' + escHtml(plat.label) + '</span>' : '') + '</div>' +
        '<div class="room-state ' + st.cls + '"><span class="state-dot ' + st.dot + '"></span>' + st.text + '</div>' +
        (subParts.length ? '<div class="room-sub">' + escHtml(subParts.join(' · ')) + '</div>' : '') +
      '</div>' +
    '</div>' +
    titleLine +
    (metaHtml ? '<div class="room-meta">' + metaHtml + '</div>' : '') +
    '<div class="room-actions">' + actions + '</div>' +
  '</div>';
}
function renderRecRooms() {
  var listEl = document.getElementById('recRoomsList');
  var errEl = document.getElementById('recRoomsError');
  if (!listEl || !errEl) return;
  renderRecRoomsChips();
  if (recRoomsError) {
    errEl.innerHTML = '<span>' + escHtml(recRoomsError) + '</span><button class="btn btn-ghost" type="button" onclick="recRetryRooms()">重试</button>';
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
    errEl.innerHTML = '';
  }
  var total = recRooms.length;
  var list = filteredRooms();
  var countEl = document.getElementById('recRoomsCount');
  if (countEl) {
    if (!total) countEl.textContent = recRoomsLoading ? '加载中…' : '';
    else {
      var parts = [];
      parts.push((recRoomsFilter === 'all' && !recRoomsQuery) ? ('共 ' + total + ' 个直播间') : ('筛选 ' + list.length + '/' + total + ' 个'));
      if (recRoomsLoading) parts.push('刷新中…');
      else if (recRoomsAt) { var ck = formatClock(recRoomsAt); if (ck) parts.push('更新于 ' + ck); }
      countEl.textContent = parts.join(' · ');
    }
  }
  if (recRoomsLoading && total === 0) { listEl.innerHTML = '<div class="empty">加载中…</div>'; return; }
  if (total === 0) { listEl.innerHTML = '<div class="empty">还没有监控的直播间<br>点击右上角「＋ 添加直播间」开始录制</div>'; return; }
  if (list.length === 0) { listEl.innerHTML = '<div class="empty">没有符合条件的直播间</div>'; return; }
  listEl.innerHTML = list.map(renderRoomCard).join('');
}
function onRecRoomsClick(e) {
  var btn = e && e.target && e.target.closest ? e.target.closest('[data-rec-act]') : null;
  if (!btn || btn.disabled) return;
  var act = btn.getAttribute('data-rec-act');
  var id = btn.getAttribute('data-rec-id') || '';
  if (!id) return;
  if (act === 'start' || act === 'stop' || act === 'cut') recRoomAction(id, act);
  else if (act === 'auto') recToggleAuto(id);
  else if (act === 'remark') recEditRemark(id);
  else if (act === 'delete') recDeleteRoom(id);
}
async function recRoomAction(id, action) {
  if (!id || recBusyRooms[id]) return;
  recBusyRooms[id] = true;
  renderRecRooms();
  try {
    var data = await api('POST', '/api/recorder/rooms/' + encodeURIComponent(id) + '/' + action, {});
    if (!data) toast('请求失败，请检查网络后重试');
    else if (data.error || data.ok === false) toast(String(data.error || '操作失败'));
    else {
      toast(action === 'start' ? '已开始录制' : action === 'stop' ? '已停止录制' : '已切割分段');
      await recRefreshRoomsAndOverview();
    }
  } catch (e) { toast('操作失败'); }
  delete recBusyRooms[id];
  renderRecRooms();
}
async function recToggleAuto(id) {
  var room = findRecRoom(id);
  if (!room || recBusyRooms[id]) return;
  var next = !room.autoCheck;
  recBusyRooms[id] = true;
  renderRecRooms();
  try {
    var data = await api('PUT', '/api/recorder/rooms/' + encodeURIComponent(id), { autoCheck: next });
    if (!data) toast('请求失败，请检查网络后重试');
    else if (data.error || data.ok === false) toast(String(data.error || '操作失败'));
    else {
      toast(next ? '已开启自动监控' : '已关闭自动监控');
      await recRefreshRoomsAndOverview();
    }
  } catch (e) { toast('操作失败'); }
  delete recBusyRooms[id];
  renderRecRooms();
}
async function recEditRemark(id) {
  var room = findRecRoom(id);
  if (!room || recBusyRooms[id]) return;
  var input = prompt('编辑备注名称（留空则恢复默认名称）', room.remarks || '');
  if (input === null) return;
  input = String(input).trim().slice(0, 60);
  recBusyRooms[id] = true;
  renderRecRooms();
  try {
    var data = await api('PUT', '/api/recorder/rooms/' + encodeURIComponent(id), { remarks: input });
    if (!data) toast('请求失败，请检查网络后重试');
    else if (data.error || data.ok === false) toast(String(data.error || '保存失败'));
    else {
      toast('备注已保存');
      await recRefreshRoomsAndOverview();
    }
  } catch (e) { toast('保存失败'); }
  delete recBusyRooms[id];
  renderRecRooms();
}
async function recDeleteRoom(id) {
  var room = findRecRoom(id);
  if (!room || recBusyRooms[id]) return;
  var name = roomDisplayName(room);
  var tip = '确定删除直播间「' + name + '」？' + (room.recording ? '\n该直播间正在录制，删除后录制将会停止。' : '');
  if (!confirm(tip)) return;
  recBusyRooms[id] = true;
  renderRecRooms();
  try {
    var data = await api('DELETE', '/api/recorder/rooms/' + encodeURIComponent(id));
    if (!data) toast('请求失败，请检查网络后重试');
    else if (data.error || data.ok === false) toast(String(data.error || '删除失败'));
    else {
      toast('已删除直播间');
      await recRefreshRoomsAndOverview();
    }
  } catch (e) { toast('删除失败'); }
  delete recBusyRooms[id];
  renderRecRooms();
}

// ---------- 添加直播间 ----------
function recAddIsOpen() {
  var modal = document.getElementById('recAddModal');
  return !!(modal && modal.classList.contains('open'));
}
function recLegacyOverlayOpen() {
  var vo = document.getElementById('videoPlayerOverlay');
  return !!(vo && vo.style.display === 'flex');
}
function openRecAdd() {
  var modal = document.getElementById('recAddModal');
  if (!modal) return;
  modal.classList.add('open');
  document.body.style.overflow = 'hidden';
  var res = document.getElementById('recAddResult');
  if (res && !recAddSubmitting) { res.className = 'rec-result'; res.innerHTML = ''; }
  var btn = document.getElementById('recAddSubmitBtn');
  if (btn && !recAddSubmitting) { btn.disabled = false; btn.textContent = '开始添加'; }
  var ta = document.getElementById('recAddInput');
  if (ta) setTimeout(function() { try { ta.focus(); } catch (e) {} }, 80);
}
function closeRecAdd() {
  var modal = document.getElementById('recAddModal');
  if (modal) modal.classList.remove('open');
  if (!recPlayerOpen && !recLegacyOverlayOpen()) document.body.style.overflow = '';
}
function setRecAddPlatform(platform) {
  if (!REC_PROVIDER_URLS[platform]) return;
  recAddPlatform = platform;
  var row = document.getElementById('recPlatRow');
  if (!row) return;
  var chips = row.querySelectorAll('.rec-plat');
  for (var i = 0; i < chips.length; i++) {
    chips[i].classList.toggle('active', chips[i].getAttribute('data-plat') === platform);
  }
}
// 与桌面端 parseQuickAddInputs 同思路的简化版：提取链接 / 房间号，纯编号按所选平台拼 URL
function parseRecorderInputs(raw, platform) {
  var out = [], seenInput = {};
  function add(value) {
    var s = String(value || '').trim().replace(/[).,;!?]+$/, '');
    if (!s) return;
    var k = s.toLowerCase();
    if (seenInput[k]) return;
    seenInput[k] = 1;
    out.push(s);
  }
  var urlRe = /(?:https?:\/\/[^\s，。；、"'<>（）()]+|(?:[A-Za-z0-9-]+\.)+(?:com|cn|tv|net)\/[^\s，。；、"'<>（）()]+)/gi;
  var lines = String(raw || '').split(/\r?\n/);
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var urls = line.match(urlRe) || [];
    if (urls.length) { for (var u = 0; u < urls.length; u++) add(urls[u]); continue; }
    var before = out.length;
    var tokens = line.split(/\s+/);
    for (var j = 0; j < tokens.length; j++) {
      var token = tokens[j];
      if (token && /^[A-Za-z0-9_.-]+$/.test(token) && !/^\d{1,4}[-.]\d{1,2}([-.]\d{1,2})?$/.test(token)) add(token);
    }
    if (out.length === before) {
      // 兜底：从「房间号：123456」等中文分享文案里提取编号
      var m = line.match(/(?:房间号|直播间|房间|ID|id)[:：\s]*([A-Za-z0-9_.-]{2,})/);
      if (m) add(m[1]);
    }
  }
  var normalized = [], seenUrl = {};
  for (var k = 0; k < out.length; k++) {
    var item = out[k], url;
    if (/^[A-Za-z0-9_.-]+$/.test(item)) url = (REC_PROVIDER_URLS[platform] || REC_PROVIDER_URLS.DouYin)(item);
    else if (!/^https?:\/\//i.test(item) && item.indexOf('.') !== -1) url = 'https://' + item;
    else url = item;
    var uk = url.toLowerCase();
    if (seenUrl[uk]) continue;
    seenUrl[uk] = 1;
    normalized.push(url);
  }
  return normalized;
}
function showRecAddResult(lines) {
  var el = document.getElementById('recAddResult');
  if (!el) return;
  var okCount = 0, failCount = 0;
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].ok === true) okCount++;
    else if (lines[i].ok === false) failCount++;
  }
  var html = '';
  if (okCount || failCount) {
    html += '<div class="rhead">' + (okCount ? '成功 ' + okCount + ' 个' : '') + (okCount && failCount ? '，' : '') + (failCount ? '失败 ' + failCount + ' 个' : '') + '</div>';
  }
  html += lines.map(function(l) {
    var cls = l.ok === true ? ' good' : l.ok === false ? ' bad' : '';
    var prefix = l.ok === true ? '✓ ' : l.ok === false ? '✕ ' : '· ';
    return '<div class="rline' + cls + '">' + prefix + escHtml(String(l.text || '')) + '</div>';
  }).join('');
  el.innerHTML = html;
  el.className = 'rec-result show' + (failCount && !okCount ? ' err' : (okCount && !failCount ? ' ok' : ''));
}
async function submitRecAdd(preResolvedUrls) {
  if (recAddSubmitting) return;
  var ta = document.getElementById('recAddInput');
  var raw = ta ? (ta.value || '') : '';
  var urls = (Array.isArray(preResolvedUrls) && preResolvedUrls.length) ? preResolvedUrls : parseRecorderInputs(raw, recAddPlatform);
  if (!urls.length) {
    showRecAddResult([{ ok: false, text: '未识别到直播间链接或房间号，请粘贴分享文案/链接，或直接输入房间号' }]);
    return;
  }
  var autoEl = document.getElementById('recAddAuto');
  var autoCheck = autoEl ? !!autoEl.checked : true;
  var submitBtn = document.getElementById('recAddSubmitBtn');
  recAddSubmitting = true;
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = '正在处理…'; }
  var lines = [];
  try {
    var finalUrls = urls.slice();
    // 1) 预检解析（接口不可用时直接进入添加）
    var resolved = await api('POST', '/api/recorder/rooms/resolve', { urls: urls });
    if (resolved && Array.isArray(resolved.results) && resolved.results.length) {
      var aligned = resolved.results.length === urls.length;
      var keep = [];
      for (var i = 0; i < resolved.results.length; i++) {
        var item = resolved.results[i] || {};
        var src = String((aligned ? urls[i] : item.input) || item.input || urls[i] || '');
        var label = String(item.input || src || '');
        if (item.exists) { lines.push({ ok: true, text: label + '：已在监控列表中，已跳过' }); continue; }
        if (item.ok === false || item.error) { lines.push({ ok: false, text: label + '：' + String(item.error || '解析失败') }); continue; }
        if (src && keep.indexOf(src) === -1) keep.push(src);
      }
      finalUrls = keep;
    } else if (resolved && resolved.error) {
      lines.push({ ok: null, text: '预检失败（' + String(resolved.error) + '），直接尝试添加' });
    }
    // 2) 添加
    if (finalUrls.length) {
      var created = await api('POST', '/api/recorder/rooms', { urls: finalUrls, autoCheck: autoCheck });
      if (!created) {
        lines.push({ ok: false, text: '添加请求失败，请检查网络或重新登录后重试' });
      } else {
        if (created.error) lines.push({ ok: false, text: String(created.error) });
        if (Array.isArray(created.results) && created.results.length) {
          for (var j = 0; j < created.results.length; j++) {
            var c = created.results[j] || {};
            var clabel = String(c.input || finalUrls[j] || finalUrls[0] || '');
            if (c.ok === false || c.error) {
              lines.push({ ok: false, text: clabel + '：' + String(c.error || '添加失败') });
            } else {
              var info = c.info || {};
              var nameText = info.remarks || info.owner || info.name || info.title || '';
              lines.push({ ok: true, text: clabel + '：已添加' + (nameText ? '（' + String(nameText) + '）' : '') });
            }
          }
        } else if (!created.error) {
          for (var k = 0; k < finalUrls.length; k++) lines.push({ ok: true, text: finalUrls[k] + '：已添加' });
        }
      }
    }
    showRecAddResult(lines);
    var okCount = 0, failCount = 0;
    lines.forEach(function(l) { if (l.ok === true) okCount++; else if (l.ok === false) failCount++; });
    if (okCount > 0) {
      if (ta && !failCount) ta.value = '';
      toast(failCount ? ('已添加 ' + okCount + ' 个，' + failCount + ' 个失败') : ('已添加 ' + okCount + ' 个直播间'));
      recRefreshRoomsAndOverview();
    } else if (!failCount) {
      toast('没有可添加的直播间');
    }
  } catch (e) {
    showRecAddResult([{ ok: false, text: '添加失败：' + String((e && e.message) || '未知错误') }]);
  }
  recAddSubmitting = false;
  if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = '开始添加'; }
}

// ---------- 录像列表 ----------
async function loadRecorderVideos(silent) {
  var seq = ++recVideosSeq;
  if (!silent) { recVideosLoading = true; recVideosError = ''; renderRecVideos(); }
  try {
    var data = await api('GET', '/api/recorder/videos?limit=60&offset=0' + (silent ? '' : '&force=1'));
    if (seq !== recVideosSeq) return;
    if (!data) {
      if (!silent || recVideos.length === 0) {
        recVideosLoading = false;
        recVideosError = '加载失败，请检查连接后重试';
        renderRecVideos();
      }
      return;
    }
    if (data.error && !Array.isArray(data.list)) {
      recVideosLoading = false;
      recVideosError = String(data.error);
      renderRecVideos();
      return;
    }
    recVideos = Array.isArray(data.list) ? data.list : [];
    recVideosTotal = (typeof data.total === 'number') ? data.total : recVideos.length;
    recVideosStats = data.stats || null;
    recVideosError = data.error ? String(data.error) : '';
    recVideosLoading = false;
    renderRecVideos();
  } catch (e) {
    if (seq !== recVideosSeq) return;
    recVideosLoading = false;
    if (!silent || recVideos.length === 0) { recVideosError = '加载失败，请检查连接后重试'; renderRecVideos(); }
  }
}
function recRefreshVideos() { loadRecorderVideos(false); }
function recRetryVideos() { loadRecorderVideos(false); }
function findRecVideo(id) {
  for (var i = 0; i < recVideos.length; i++) { if (String(recVideos[i].id) === String(id)) return recVideos[i]; }
  return null;
}
function recVideoTitle(v) { return String(v.title || v.owner || v.name || '未命名录像'); }
function filteredVideos() {
  if (recVideosFilter === 'rec') return recVideos.filter(function(v) { return !!v.recording; });
  if (recVideosFilter === 'merged') return recVideos.filter(function(v) { return v.kind === 'merged'; });
  return recVideos;
}
function setRecVideosFilter(f) {
  if (recVideosFilter === f) return;
  recVideosFilter = f;
  renderRecVideos();
}
function renderRecVideosChips() {
  var el = document.getElementById('recVideosChips');
  if (!el) return;
  var counts = { all: recVideos.length, rec: 0, merged: 0 };
  recVideos.forEach(function(v) { if (v.recording) counts.rec++; if (v.kind === 'merged') counts.merged++; });
  var defs = [['all', '全部', counts.all], ['rec', '录制中', counts.rec], ['merged', '合并成品', counts.merged]];
  el.innerHTML = defs.map(function(d) {
    return '<div class="date-chip' + (recVideosFilter === d[0] ? ' active' : '') + '" data-rec-vfilter="' + d[0] + '" onclick="setRecVideosFilter(\'' + d[0] + '\')">' + d[1] + '<span class="cnt">' + d[2] + '</span></div>';
  }).join('');
}
function renderVideoCard(v) {
  var id = String(v.id || '');
  var title = recVideoTitle(v);
  var plat = recPlatformMeta(v);
  var dur = formatDuration(v.durationSec);
  var segs = Array.isArray(v.segments) ? v.segments.length : (Number(v.segments) || 0);
  var fileCount = Number(v.fileCount) || 0;
  var thumb = id ? ('/api/recorder/videos/' + encodeURIComponent(id) + '/thumb') : '';
  var tags = '';
  if (v.recording) tags += '<span class="vtag tag-rec">录制中</span>';
  if (v.kind === 'merged') tags += '<span class="vtag tag-merged">合并成品</span>';
  if (segs > 1) tags += '<span class="vtag tag-plain">' + segs + ' 段</span>';
  else if (fileCount > 1) tags += '<span class="vtag tag-plain">' + fileCount + ' 个文件</span>';
  if (plat) tags += '<span class="plat-tag ' + plat.cls + '">' + escHtml(plat.label) + '</span>';
  var metaParts = [];
  var dt = formatDateTime(v.startMs);
  if (dt) metaParts.push(dt);
  if (v.totalSize) metaParts.push(formatBytes(v.totalSize));
  if (dur) metaParts.push(dur);
  var segLine = segs > 1 ? (segs + ' 段') : (fileCount > 1 ? (fileCount + ' 个文件') : '');
  return '<div class="video-card" data-vid="' + escHtml(id) + '">' +
    '<div class="video-thumb">' +
      '<span>🎬</span>' +
      (thumb ? '<img src="' + escHtml(thumb) + '" alt="" loading="lazy" onerror="this.remove()">' : '') +
      '<span class="vplay">▶</span>' +
      (dur ? '<span class="vdur">' + escHtml(dur) + '</span>' : '') +
    '</div>' +
    '<div class="video-info">' +
      '<div class="video-title">' + escHtml(title) + '</div>' +
      '<div class="video-owner">' + escHtml(String(v.owner || '未知主播')) + (segLine ? ' · ' + escHtml(segLine) : '') + '</div>' +
      (metaParts.length ? '<div class="video-meta">' + escHtml(metaParts.join(' · ')) + '</div>' : '') +
      (tags ? '<div class="video-tags">' + tags + '</div>' : '') +
    '</div>' +
  '</div>';
}
function renderRecVideos() {
  var listEl = document.getElementById('recVideosList');
  var errEl = document.getElementById('recVideosError');
  var countEl = document.getElementById('recVideosCount');
  if (!listEl || !errEl) return;
  if (recVideosError) {
    errEl.innerHTML = '<span>' + escHtml(recVideosError) + '</span><button class="btn btn-ghost" type="button" onclick="recRetryVideos()">重试</button>';
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
    errEl.innerHTML = '';
  }
  renderRecVideosChips();
  var total = recVideos.length;
  var list = filteredVideos();
  if (countEl) countEl.textContent = total ? ('共 ' + total + ' 条') : '';
  if (recVideosLoading && total === 0) { listEl.innerHTML = '<div class="empty">加载中…</div>'; return; }
  if (total === 0) { listEl.innerHTML = '<div class="empty">暂无录像<br>开启直播录制后，录像会自动出现在这里</div>'; return; }
  if (list.length === 0) { listEl.innerHTML = '<div class="empty">没有符合条件的录像</div>'; return; }
  listEl.innerHTML = list.map(renderVideoCard).join('');
}
function onRecVideosClick(e) {
  var card = e && e.target && e.target.closest ? e.target.closest('.video-card') : null;
  if (!card) return;
  openRecPlayer(card.getAttribute('data-vid') || '');
}

// ---------- 录像回放播放器 ----------
function recPlayerSetStatus(html) {
  var el = document.getElementById('recPlayerStatus');
  if (!el) return;
  if (!html) { el.style.display = 'none'; el.innerHTML = ''; return; }
  el.style.display = '';
  el.innerHTML = '<div>' + html + '</div>';
}
function recPlayerStopPoll() {
  if (recPlayerPollTimer) { clearTimeout(recPlayerPollTimer); recPlayerPollTimer = null; }
}
function recPlayerResetVideo() {
  var video = document.getElementById('recPlayer');
  if (!video) return;
  try { video.pause(); } catch (e) {}
  video.classList.remove('ready');
  try { video.removeAttribute('src'); video.load(); } catch (e) {}
}
function openRecPlayer(id) {
  if (!id) return;
  var overlay = document.getElementById('recPlayerOverlay');
  if (!overlay) return;
  // 播放器打开时禁止同时打开多个：先释放上一个
  if (recPlayerOpen) closeRecPlayer();
  var v = findRecVideo(id);
  recPlayerOpen = true;
  recPlayerCurrent = { id: id, title: v ? recVideoTitle(v) : '录像回放' };
  recPlayerDeadline = Date.now() + 40000;
  var titleEl = document.getElementById('recPlayerTitle');
  if (titleEl) titleEl.textContent = recPlayerCurrent.title;
  overlay.classList.add('open');
  document.body.style.overflow = 'hidden';
  recPlayerLoad();
}
function closeRecPlayer() {
  recPlayerOpen = false;
  recPlayerReqSeq++;
  recPlayerStopPoll();
  recPlayerCurrent = null;
  recPlayerResetVideo();
  recPlayerSetStatus('');
  var overlay = document.getElementById('recPlayerOverlay');
  if (overlay) overlay.classList.remove('open');
  document.body.style.overflow = (recAddIsOpen() || recLegacyOverlayOpen()) ? 'hidden' : '';
}
function recPlayerShowError(msg) {
  recPlayerStopPoll();
  recPlayerResetVideo();
  recPlayerSetStatus(escHtml(String(msg || '播放失败')) + '<div style="margin-top:10px"><button class="btn btn-primary btn-sm" type="button" onclick="retryRecPlayer()">重试</button></div>');
}
function recPlayerAttach(url) {
  recPlayerStopPoll();
  var video = document.getElementById('recPlayer');
  if (!video || !recPlayerOpen) return;
  recPlayerSetStatus('');
  video.classList.add('ready');
  video.setAttribute('src', url);
  try { video.load(); } catch (e) {}
  var p = null;
  try { p = video.play(); } catch (e) { p = null; }
  if (p && typeof p.catch === 'function') {
    p.catch(function() { /* 自动播放被浏览器拒绝时保留原生控件手动播放 */ });
  }
}
function retryRecPlayer() {
  if (!recPlayerOpen || !recPlayerCurrent) return;
  recPlayerDeadline = Date.now() + 40000;
  recPlayerLoad();
}
async function recPlayerLoad() {
  var cur = recPlayerCurrent;
  if (!recPlayerOpen || !cur) return;
  recPlayerStopPoll();
  var seq = ++recPlayerReqSeq;
  recPlayerSetStatus('正在准备 MP4…');
  var data = null;
  try {
    data = await api('GET', '/api/recorder/videos/' + encodeURIComponent(cur.id) + '/play');
  } catch (e) { data = null; }
  if (!recPlayerOpen || seq !== recPlayerReqSeq || recPlayerCurrent !== cur) return;
  if (!data) { recPlayerShowError('获取播放信息失败，请检查网络后重试'); return; }
  var job = data.job || null;
  var jobStatus = job && job.status ? String(job.status) : '';
  var errMsg = '';
  if (data.error) errMsg = String(data.error);
  else if (jobStatus === 'error' || data.status === 'error') errMsg = String((job && job.error) || '生成 MP4 失败');
  if (errMsg) { recPlayerShowError(errMsg); return; }
  var url = typeof data.url === 'string' ? data.url : '';
  var ready = data.ready !== false;
  if (url && ready) { recPlayerAttach(url); return; }
  if (Date.now() >= recPlayerDeadline) {
    recPlayerShowError('等待 MP4 生成超时，请稍后重试');
    return;
  }
  if (jobStatus) {
    recPlayerSetStatus('正在准备 MP4…<div style="font-size:11.5px;opacity:.7;margin-top:4px">任务状态：' + escHtml(jobStatus) + '</div>');
  }
  recPlayerPollTimer = setTimeout(function() { recPlayerPollTimer = null; recPlayerLoad(); }, 1500);
}

// ---------- 实时刷新：SSE（fetch 流式读取，支持 X-Token）+ 兜底轮询 ----------
function recPanelActive() {
  var main = document.getElementById('mainPage');
  return !document.hidden && !!main && !main.classList.contains('hidden');
}
function stopRecorderEvents() {
  if (recEventReconnectTimer) { clearTimeout(recEventReconnectTimer); recEventReconnectTimer = null; }
  if (recEventDebounce) { clearTimeout(recEventDebounce); recEventDebounce = null; }
  var ctrl = recEventCtrl;
  recEventCtrl = null;
  recEventConnected = false;
  if (ctrl) { try { ctrl.abort(); } catch (e) {} }
}
function scheduleRecorderReconnect() {
  if (recEventReconnectTimer) return;
  if (!recPanelActive()) return;
  recEventReconnectTimer = setTimeout(function() {
    recEventReconnectTimer = null;
    startRecorderEvents();
  }, 3000);
}
function scheduleRecorderRefresh() {
  if (recEventDebounce) clearTimeout(recEventDebounce);
  recEventDebounce = setTimeout(function() {
    recEventDebounce = null;
    if (!recPanelActive()) return;
    if (currentTab === 'rooms') {
      loadRecorderOverview();
      loadRecorderRooms(true);
    } else if (currentTab === 'videos') {
      loadRecorderVideos(true);
    }
  }, 300);
}
function handleRecEventLine(line) {
  if (!line) return;
  if (line.charAt(0) === ':') return; // 心跳（: ping）
  var payload = '';
  if (line.indexOf('data:') === 0) payload = line.slice(5).trim();
  else return; // event:/id:/retry: 等字段忽略
  if (!payload || payload === '[DONE]') return;
  var evt = null;
  try { evt = JSON.parse(payload); } catch (e) { return; }
  if (!evt || !evt.type) return;
  if (evt.type === 'data' || evt.type === 'overview') scheduleRecorderRefresh();
  else if (evt.type === 'status') { if (currentTab === 'rooms') loadRecorderOverview(); }
}
function startRecorderEvents() {
  if (recEventCtrl || recEventReconnectTimer) return;
  if (!recPanelActive()) return;
  if (typeof fetch !== 'function' || typeof AbortController === 'undefined') return;
  var ctrl = new AbortController();
  recEventCtrl = ctrl;
  var headers = {};
  if (authToken) headers['X-Token'] = authToken;
  fetch('/api/recorder/events', {
    method: 'GET',
    headers: headers,
    credentials: 'same-origin',
    cache: 'no-store',
    signal: ctrl.signal
  }).then(function(res) {
    if (res && (res.status === 401 || res.status === 403)) {
      // 会话失效：回到登录页（showLogin 会 abort 本连接并停止轮询/重连）
      showLogin();
      return;
    }
    if (!res || !res.ok || !res.body || typeof res.body.getReader !== 'function') {
      throw new Error('sse unavailable');
    }
    var reader = res.body.getReader();
    var decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;
    var buf = '';
    recEventConnected = true;
    function pump() {
      return reader.read().then(function(r) {
        if (recEventCtrl !== ctrl) { try { reader.cancel(); } catch (e) {} return; }
        if (r.done) throw new Error('sse closed');
        var chunk = r.value;
        var text = decoder ? decoder.decode(chunk, { stream: true }) : '';
        if (!decoder && chunk) { for (var i = 0; i < chunk.length; i++) text += String.fromCharCode(chunk[i]); }
        buf += text;
        var idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          var line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (line) { try { handleRecEventLine(line); } catch (e) { /* 单行事件解析失败不影响后续事件 */ } }
        }
        if (buf.length > 65536) buf = ''; // 异常超长行保护
        return pump();
      });
    }
    return pump();
  }).catch(function() {
    if (recEventCtrl === ctrl) {
      recEventCtrl = null;
      recEventConnected = false;
      scheduleRecorderReconnect();
    }
  });
}
function stopRecRoomsPoll() {
  if (recRoomsPollTimer) { clearTimeout(recRoomsPollTimer); recRoomsPollTimer = null; }
}
// 录制 tab 兜底轮询：SSE 正常时 10s，SSE 断开时 5s
function scheduleRecRoomsPoll() {
  if (recRoomsPollTimer) return;
  var interval = recEventConnected ? 10000 : 5000;
  recRoomsPollTimer = setTimeout(function() {
    recRoomsPollTimer = null;
    if (!recPanelActive()) return;
    if (currentTab !== 'rooms') return;
    loadRecorderOverview();
    loadRecorderRooms(true);
    scheduleRecRoomsPoll();
  }, interval);
}
// 登出/会话失效：停止 SSE、轮询、播放器并清理录播状态
function stopRecorderLive() {
  stopRecorderEvents();
  stopRecRoomsPoll();
  closeRecAdd();
  closeRecPlayer();
  recOverview = null; recOverviewError = '';
  recRooms = []; recRoomsAt = 0; recRoomsLoading = false; recRoomsError = '';
  recRoomsFilter = 'all'; recRoomsQuery = ''; recRoomsSeq++;
  recBusyRooms = {};
  recVideos = []; recVideosTotal = 0; recVideosStats = null; recVideosFilter = 'all';
  recVideosLoading = false; recVideosError = ''; recVideosSeq++;
  var s = document.getElementById('recRoomSearch');
  if (s) s.value = '';
  var listEl = document.getElementById('recRoomsList');
  if (listEl) listEl.innerHTML = '';
  var vEl = document.getElementById('recVideosList');
  if (vEl) vEl.innerHTML = '';
  var oEl = document.getElementById('recOverview');
  if (oEl) oEl.innerHTML = '';
  var oe = document.getElementById('recOverviewError');
  if (oe) { oe.classList.add('hidden'); oe.innerHTML = ''; }
}
