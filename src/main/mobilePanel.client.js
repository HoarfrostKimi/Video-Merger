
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
  document.getElementById('loginPage').classList.remove('hidden');
  document.getElementById('mainPage').classList.add('hidden');
  document.getElementById('bottomBar').classList.add('hidden');
}
function showMain() {
  document.getElementById('loginPage').classList.add('hidden');
  document.getElementById('mainPage').classList.remove('hidden');
  document.getElementById('bottomBar').classList.remove('hidden');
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

// === Tab 切换 ===
function switchTab(tab) {
  var tabs = ['groups','upload','settings'];
  document.querySelectorAll('.tab').forEach((t, i) => t.classList.toggle('active', tabs[i] === tab));
  document.getElementById('tabGroups').classList.toggle('hidden', tab !== 'groups');
  document.getElementById('tabUpload').classList.toggle('hidden', tab !== 'upload');
  document.getElementById('tabSettings').classList.toggle('hidden', tab !== 'settings');
  document.getElementById('bottomBar').style.display = tab === 'groups' ? 'flex' : 'none';
  if (tab === 'upload') loadMergedFiles();
  if (tab === 'settings') loadSettings();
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
// 页面可见且已登录进入主面板时才恢复轮询
document.addEventListener('visibilitychange', function() {
  var mainVisible = !document.getElementById('mainPage').classList.contains('hidden');
  if (!document.hidden && mainVisible) startPolling();
  else if (document.hidden) stopPolling();
});
