'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const cfg = require('./src/config');
const { probeResolution } = require('./src/probe');
const engineClient = require('./src/engineClient');
const library = require('./src/library');
const media = require('./src/media');
const playbackApi = require('./src/playbackApi');
const roomMeta = require('./src/roomMeta');
const { sameOriginWriteAllowed } = require('./src/mergerProxy');
const { normPath, safeJoin, Lru } = require('./src/util');

// proxyfix-strip: 用户级环境变量残留 HTTP_PROXY=127.0.0.1:7897，代理未运行时会导致 ffmpeg 拉流全部走死代理报 -138
for (const _k of Object.keys(process.env)) {
  if (/^(http_proxy|https_proxy|all_proxy)$/i.test(_k)) delete process.env[_k];
}

const PLATFORM_LABEL = {
  DouYin: '抖音',
  DouYu: '斗鱼',
  HuYa: '虎牙',
  Bilibili: '哔哩哔哩',
  XHS: '小红书',
  TikTok: 'TikTok',
  Kuaishou: '快手'
};

const PROVIDER_URL = {
  DouYin: (id) => `https://live.douyin.com/${id}`,
  Bilibili: (id) => `https://live.bilibili.com/${id}`,
  HuYa: (id) => `https://www.huya.com/${id}`,
  DouYu: (id) => `https://www.douyu.com/${id}`
};

// 原始直播地址的封装类型：.m3u8 走 HLS 播放器，其余（FLV）交给 mpegts.js 直连播放
function liveStreamProtocol(streamUrl) {
  try {
    return new URL(String(streamUrl)).pathname.toLowerCase().endsWith('.m3u8') ? 'hls' : 'flv';
  } catch (e) {
    return 'flv';
  }
}

// ---------------- 工具 ----------------
// JSON 一律带 gzip：/api/videos 实测 109KB，压完 15KB 左右，弱 Wi-Fi 上差别明显。
// gzip 走异步：同步压缩会把事件循环占住几毫秒，HLS 分片请求跟着排队。
function sendJson(res, status, data) {
  const raw = Buffer.from(JSON.stringify(data));
  const acceptEncoding = String((res.req && res.req.headers['accept-encoding']) || '');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Vary: 'Accept-Encoding'
  };
  if (raw.length > 1024 && /\bgzip\b/.test(acceptEncoding)) {
    zlib.gzip(raw, (err, gz) => {
      if (res.writableEnded || res.destroyed) return;
      if (!err) {
        headers['Content-Encoding'] = 'gzip';
        headers['Content-Length'] = String(gz.length);
        res.writeHead(status, headers);
        return res.end(gz);
      }
      headers['Content-Length'] = String(raw.length);
      res.writeHead(status, headers);
      res.end(raw);
    });
    return;
  }
  headers['Content-Length'] = String(raw.length);
  res.writeHead(status, headers);
  return res.end(raw);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function diskInfo() {
  const roots = cfg.get().recordRoots;
  for (const target of roots) {
    try {
      const st = await fs.promises.statfs(target);
      const total = st.blocks * st.bsize;
      const free = st.bavail * st.bsize;
      return { path: path.parse(target).root, total, free, used: total - free, usedPercent: total ? Math.round(((total - free) / total) * 100) : 0 };
    } catch (e) {
      /* 这个根目录不可用，试下一个 */
    }
  }
  return null;
}

// ---------------- 房间 ----------------
let roomsCache = { at: 0, list: [], error: null };
let roomsInflight = null; // in-flight 去重：多设备同时轮询时只放一个请求到上游

function parseProgress(p) {
  if (!p) return { time: null, size: null };
  const rawTime = typeof p === 'string' ? p : (p.time || '');
  const m = String(rawTime).match(/^(\d{2}:\d{2}:\d{2})(?:\s+(.+))?$/);
  if (m) return { time: m[1], size: (m[2] && m[2].trim()) || (typeof p === 'object' ? p.size || null : null) };
  if (typeof p !== 'string') return { time: rawTime || null, size: p.size || null };
  return { time: p, size: null };
}

// 上游 savePath 在录制中可能尚未生成（实际写入的是同前缀的 _PART000.flv），
// 这里异步在磁盘上找到本场真实分段列表，返回文件列表与总大小，避免同步 I/O 阻塞事件循环。
async function resolveRealSegments(savePath) {
  try {
    if (!savePath) return [];
    const dir = path.dirname(savePath);
    const fileName = path.basename(savePath);
    const ext = path.extname(fileName);
    const base = fileName.slice(0, -ext.length);
    const names = await fs.promises.readdir(dir);
    const matched = names.filter((f) => (f === fileName || f.startsWith(base + '_PART')) && path.extname(f) === ext);
    const stats = await Promise.all(
      matched.map(async (f) => {
        const full = path.join(dir, f);
        try {
          const st = await fs.promises.stat(full);
          return st.isFile() ? { path: full, size: st.size, mtimeMs: st.mtimeMs } : null;
        } catch (e) {
          return null; // 单个文件正被移动/重命名时跳过
        }
      })
    );
    return stats.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
  } catch (e) {
    return [];
  }
}

// ---------------- 录制真实分辨率探测（ffprobe 优先，没有则 ffmpeg -i 回退 + LRU 缓存） ----------------
const resCache = new Lru(5000); // key -> { width, height, ts, permanent }
const probingKeys = new Set();  // 排队中 + 执行中（防重复入队）
const probeQueue = [];          // 待执行队列（限并发，避免翻视频库时瞬间拉起几百个 ffprobe）
let probeActive = 0;
const PROBE_MAX_ACTIVE = 4;
const PROBE_MAX_QUEUE = 600;
const rateHistory = new Map(); // roomId -> [{ bytes, ts }] 用于实时码率滑动平均

function qualityMinShortEdge() {
  const n = Number(cfg.get().qualityMinShortEdge);
  return Number.isFinite(n) ? n : 1000;
}

function resCacheKey(filePath, opts = {}) {
  if (opts.permanent && opts.size != null && opts.mtimeMs != null) {
    return `${filePath}:${opts.size}:${Math.round(opts.mtimeMs)}`;
  }
  return filePath;
}

function formatBytesSize(bytes) {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(2)} MB`;
}

function drainProbeQueue() {
  while (probeActive < PROBE_MAX_ACTIVE && probeQueue.length) {
    const { key, filePath, permanent } = probeQueue.shift();
    probeActive++;
    // 统一走 probe：有 ffprobe 用 ffprobe，只有 ffmpeg 时自动回退 ffmpeg -i 解析宽高
    probeResolution(filePath, {
      ffprobePath: cfg.ffprobePath(),
      ffmpegPath: cfg.ffmpegPath(),
      timeoutMs: 10000
    }).then((res) => {
      if (res && res.width > 0 && res.height > 0) {
        resCache.set(key, { width: Number(res.width), height: Number(res.height), ts: Date.now(), permanent: !!permanent });
      }
    }).catch(() => {
      /* 探测失败下轮重试 */
    }).finally(() => {
      probingKeys.delete(key);
      probeActive--;
      drainProbeQueue();
    });
  }
}

// opts.permanent: 已录制完成的文件按 path+size+mtime 缓存，文件不变则长期有效；录制中的文件 30 秒后允许重探
function probeRealResolution(filePath, opts = {}) {
  if (!filePath) return undefined;
  const key = resCacheKey(filePath, opts);
  const cached = resCache.get(key);
  if (cached) {
    if (cached.permanent || opts.permanent) return cached;
    if (Date.now() - cached.ts < 30000) return cached;
  }
  if (probingKeys.has(key) || probeQueue.length >= PROBE_MAX_QUEUE) return cached;
  probingKeys.add(key);
  probeQueue.push({ key, filePath, permanent: !!opts.permanent });
  drainProbeQueue();
  return cached;
}

// 视频库场次分辨率汇总：任一分段低于阈值标红「非原画」，全部达标标绿「正常原画」，未探全标灰「检测中」
function attachVideoRes(list) {
  const minEdge = qualityMinShortEdge();
  return (list || []).map((item) => {
    let res = '';
    let resOk = null;
    let resLabel = minEdge > 0 ? '检测中' : '';
    try {
      const session = library.getById(item.id);
      const files = session && Array.isArray(session.files) ? session.files : [];
      if (files.length) {
        const known = [];
        const low = [];
        for (const f of files) {
          const fp = f.path || path.join(item.dir || session.dir || '', f.name);
          const c = probeRealResolution(fp, { permanent: !item.recording, size: f.size, mtimeMs: f.mtimeMs });
          if (c) {
            known.push(c);
            if (minEdge > 0 && Math.min(c.width, c.height) < minEdge) low.push(c);
          }
        }
        if (minEdge <= 0) {
          if (known.length) res = `${known[0].width}×${known[0].height}`;
        } else if (low.length) {
          resOk = false;
          resLabel = '非原画';
          res = `${low[0].width}×${low[0].height}`;
        } else if (known.length === files.length && known.length > 0) {
          resOk = true;
          resLabel = '正常原画';
          res = `${known[0].width}×${known[0].height}`;
        } else if (known.length) {
          res = `${known[0].width}×${known[0].height}`;
        }
      }
    } catch (e) { /* 探测异常不影响视频列表主流程 */ }
    return { ...item, res, resOk, resLabel };
  });
}

async function normalizeRoom(r) {
  const li = r.liveInfo || null;
  const rh = r.recordHandle || null;
  const liveOwner = (li && li.owner) || '';
  const liveAvatar = (li && li.avatar) || '';
  // 暂停监控后上游不再返回 liveInfo：把这次看到的非空值记下来，之后一直沿用。
  if (liveOwner || liveAvatar) roomMeta.remember(r.providerId, r.channelId, { owner: liveOwner, avatar: liveAvatar });
  const meta = roomMeta.get(r.providerId, r.channelId);
  const owner = liveOwner || (meta && meta.owner) || '';
  const avatar = liveAvatar || (r.extra && r.extra.avatar) || (meta && meta.avatar) || '';
  const liveStartMs = li && li.liveStartTime ? Date.parse(li.liveStartTime) : null;
  const prog = parseProgress(rh && rh.progress);
  const isRec = r.state === 'recording' && !!rh;
  let realFile = rh ? rh.savePath : null;
  let recordRes = '';
  let recordOk = null;
  const minEdge = qualityMinShortEdge();
  let recordOkLabel = minEdge > 0 ? '检测中' : '';
  let recordSize = prog.size;
  let recordRate = '';
  if (isRec) {
    const segs = await resolveRealSegments(rh.savePath);
    if (segs.length) {
      realFile = segs[segs.length - 1].path;
      const totalBytes = segs.reduce((s, f) => s + f.size, 0);
      if (totalBytes > 0) recordSize = formatBytesSize(totalBytes);

      // 实时码率：统计最近最多 25 秒内本场文件总字节数的实际增长速度
      const now = Date.now();
      let arr = rateHistory.get(r.id) || [];
      if (arr.length && totalBytes < arr[arr.length - 1].bytes) arr = []; // 分段基准切换，重算基准
      arr.push({ bytes: totalBytes, ts: now });
      while (arr.length > 2 && now - arr[0].ts > 25000) arr.shift();
      rateHistory.set(r.id, arr);
      if (arr.length >= 2) {
        const dt = (now - arr[0].ts) / 1000;
        if (dt >= 2) {
          const mbps = ((totalBytes - arr[0].bytes) * 8) / dt / 1000000;
          if (mbps >= 0 && mbps < 200) recordRate = `${mbps.toFixed(2)} Mbps`;
        }
      }
    }
    const cached = probeRealResolution(realFile);
    if (cached) {
      recordRes = `${cached.width}×${cached.height}`;
      if (minEdge > 0) {
        // 判定标准：短边达到阈值（默认 1000，如 1080/1088）算正常；低于阈值算不正常（未达原画）
        recordOk = Math.min(cached.width, cached.height) >= minEdge;
        recordOkLabel = recordOk ? '正常' : '不正常';
      }
    }
  } else {
    rateHistory.delete(r.id);
  }
  return {
    id: r.id,
    providerId: r.providerId,
    platform: PLATFORM_LABEL[r.providerId] || r.providerId,
    channelId: String(r.channelId),
    liveId: (li && li.liveId) || '',
    url: r.channelURL || '',
    name: r.remarks || owner || String(r.channelId),
    remarks: r.remarks || '',
    owner,
    avatar,
    cover: (li && li.cover) || '',
    title: (li && li.title) || '',
    living: !!(li && li.living),
    liveStartMs,
    liveDurationMs: liveStartMs && li.living ? Math.max(0, Date.now() - liveStartMs) : null,
    state: r.state || 'idle',
    recording: r.state === 'recording',
    autoCheck: !r.disableAutoCheck,
    recordFile: realFile,
    recordTime: prog.time,
    recordSize,
    recordRate,
    recordRes,
    recordOk,
    recordOkLabel,
    lastRecordMs: r.extra ? r.extra.lastRecordTime || null : null,
    createdAtMs: r.extra ? r.extra.createTimestamp || null : null,
    overrides: r.overrides || null,
    sendToWebhook: !!r.sendToWebhook
  };
}

async function getRooms(force = false) {
  // 用 at 判断缓存是否新鲜，不能用 list.length：一个房间都没有时列表永远为空，
  // 会让每个 5 秒轮询都去打上游。
  if (!force && roomsCache.at && Date.now() - roomsCache.at < 2500) return roomsCache;
  if (roomsInflight) return roomsInflight;
  roomsInflight = (async () => {
    try {
      const { list } = await engineClient.listRecorders();
      const normalized = await Promise.all(list.map(normalizeRoom));
      const aliveIds = new Set(normalized.map((x) => x.id));
      for (const id of rateHistory.keys()) {
        if (!aliveIds.has(id)) rateHistory.delete(id);
      }
      normalized.sort((a, b) => {
        const rank = (x) => (x.recording ? 0 : x.living ? 1 : 2);
        if (rank(a) !== rank(b)) return rank(a) - rank(b);
        return String(a.name).localeCompare(String(b.name), 'zh-CN');
      });
      roomsCache = { at: Date.now(), list: normalized, error: null };
    } catch (e) {
      // 失败也记录时间，避免桌面端离线时每个请求都立刻重打上游；错误仍会返回给前端。
      roomsCache = { ...roomsCache, at: Date.now(), error: e.message };
    } finally {
      roomsInflight = null;
    }
    return roomsCache;
  })();
  return roomsInflight;
}

// 已经暂停监控、但本地还没有名字/头像的旧房间：后台通过解析接口补一次并缓存。
// 30 分钟内不重复尝试，避免桌面端离线时每次刷新都打上游。
const META_RESOLVE_RETRY_MS = 30 * 60 * 1000;
const metaResolveAt = new Map();
async function hydratePausedRoomMeta(rooms) {
  const targets = rooms.filter((r) => !r.autoCheck && (!r.avatar || r.name === r.channelId));
  if (!targets.length) return;
  let next = 0;
  const workers = Array.from({ length: Math.min(3, targets.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= targets.length) return;
      const r = targets[i];
      const key = roomMeta.key(r.providerId, r.channelId);
      if (Date.now() - (metaResolveAt.get(key) || 0) < META_RESOLVE_RETRY_MS) continue;
      const makeUrl = PROVIDER_URL[r.providerId];
      if (!makeUrl) continue;
      metaResolveAt.set(key, Date.now());
      try {
        const info = await engineClient.resolveChannel(makeUrl(r.channelId));
        if (!info) continue;
        const owner = info.owner || '';
        const avatar = info.avatar || '';
        if (!owner && !avatar) continue;
        roomMeta.remember(r.providerId, r.channelId, { owner, avatar });
        // 当前缓存里的展示对象也立刻补上，不用等下一次上游刷新
        const cur = roomsCache.list.find((x) => x.id === r.id);
        if (cur) {
          if (owner) cur.owner = owner;
          if (avatar) cur.avatar = avatar;
          cur.name = cur.remarks || cur.owner || String(cur.channelId);
        }
      } catch (e) {
        /* 解析失败就等下次重试 */
      }
    }
  });
  await Promise.all(workers);
}

function activeRecordPaths(rooms) {
  const set = new Set();
  for (const r of rooms) if (r.recordFile) set.add(normPath(r.recordFile));
  return set;
}

// ---------------- 后台刷新 ----------------
let loopTimer = null;
async function refreshAll(force = false) {
  const rooms = await getRooms(force);
  if (rooms.list.length) hydratePausedRoomMeta(rooms.list).catch(() => {});
  // 先拉直播历史：扫描时要靠 live_id 把同一场直播的碎片并成一场，顺序不能反
  if (rooms.list.length) {
    try {
      await library.refreshHistory(rooms.list, force);
    } catch (e) {
      /* 历史拉不到就退回按时间近似归并 */
    }
  }
  const active = activeRecordPaths(rooms.list);
  // O-15：把活跃录制数告诉 media，录制期间转封装/HLS 主动让路（并发下调、空闲回收加快）
  media.setActiveRecordingCount(active.size);
  // 没有活跃录制时交给 library 按 idleScanIntervalMs 判断是否跳过扫描（静默期少读盘）；
  // 有录制时仍按 scanIntervalMs 刷新并绕过目录缓存重新 stat 录制中的文件。
  await library.refresh(active, force, { idle: active.size === 0 });
  return rooms;
}

function startLoop() {
  const interval = Math.max(5000, cfg.get().scanIntervalMs || 20000);
  if (loopTimer) clearTimeout(loopTimer);
  // setTimeout 链：上一轮跑完再排下一轮，refreshAll 偶尔慢也不会重入叠加
  const schedule = () => {
    loopTimer = setTimeout(tick, interval);
  };
  const tick = () => {
    refreshAll().catch(() => {}).finally(schedule);
  };
  refreshAll(true).catch(() => {}).finally(schedule);
}

// ---------------- 鉴权（可选） ----------------
// 定长比较，避免按字符逐位比较泄露口令前缀信息
function tokenEq(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function authorized(req, url) {
  const token = (cfg.get().auth && cfg.get().auth.token) || '';
  if (!token) return true;
  const q = url.searchParams.get('token');
  if (q && tokenEq(q, token)) return true;
  if (tokenEq(req.headers['x-token'] || '', token)) return true;
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)dash_token=([^;]+)/);
  if (m) {
    // 畸形 cookie（如 dash_token=%）解码会抛 URIError，按未提供处理而不是 500
    try {
      if (tokenEq(decodeURIComponent(m[1]), token)) return true;
    } catch (e) { /* ignore */ }
  }
  return false;
}

// 停止某一路 HLS 推流，并在进程退出后清掉分片目录。
// 直接 media.stopHls 只会把会话从表里移除，不走空闲清理循环，目录会留下来。
function stopHlsAndCleanup(key) {
  const session = media.hlsSession(key);
  media.stopHls(key);
  if (session) {
    const rm = () => {
      try {
        fs.rmSync(session.dir, { recursive: true, force: true });
      } catch (e) { /* ignore */ }
    };
    if (session.proc && session.proc.exitCode === null) {
      const timer = setTimeout(rm, 3000);
      if (timer.unref) timer.unref();
      session.proc.once('close', () => {
        clearTimeout(timer);
        rm();
      });
    } else {
      rm();
    }
  }
  return !!session;
}

// Host 校验：只放行本机地址，防 DNS rebinding（恶意网页把域名解析到内网 IP 来偷数据）
let hostCache = { at: 0, set: new Set() };
function hostAllowed(req) {
  const raw = String(req.headers.host || '');
  if (!raw) return false;
  let name = raw;
  if (name.startsWith('[')) name = name.slice(1, name.indexOf(']')); // IPv6 [::1]:8080
  else name = name.split(':')[0];
  name = name.toLowerCase();
  if (Date.now() - hostCache.at > 30000) {
    const set = new Set(['localhost', '127.0.0.1', '::1', os.hostname().toLowerCase()]);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const n of list || []) set.add(String(n.address).toLowerCase());
    }
    hostCache = { at: Date.now(), set };
  }
  return hostCache.set.has(name);
}

// ---------------- 路由 ----------------
async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  // 健康检查（局域网总控台用）
  if (p === '/api/check-interval' || p === '/api/health') {
    const ping = await engineClient.ping();
    return sendJson(res, 200, { ok: true, engine: ping, time: Date.now() });
  }

  // 跳到视频合并 App 的手机面板（用它自带的 #token= 免登录，不改动 App）
  if (p === '/api/config' && method === 'GET') {
    const addr = server.address();
    const livePort = addr && typeof addr === 'object' ? addr.port : cfg.get().port;
    return sendJson(res, 200, {
      port: livePort,
      recordRoots: cfg.get().recordRoots,
      mergedDir: cfg.get().mergedDir,
      ffmpeg: cfg.ffmpegPath(),
      hlsLimit: (cfg.get().hls && cfg.get().hls.maxSessions) || 4
    });
  }

  // 录制引擎实时指标：引擎未运行/不可达时返回 null，由前端显示「引擎未运行或暂时不可用」
  if (p === '/api/engine/metrics' && method === 'GET') {
    let metrics = null;
    try {
      metrics = await engineClient.getMetrics();
    } catch (e) { /* 引擎不可达按未运行处理 */ }
    return sendJson(res, 200, { metrics });
  }

  if (p === '/api/rescan' && method === 'POST') {
    const rooms = await getRooms(true);
    if (rooms.list.length) await library.refreshHistory(rooms.list, true).catch(() => {});
    await library.refresh(activeRecordPaths(rooms.list), true);
    return sendJson(res, 200, { ok: true, stats: library.stats(), rooms: rooms.list.length });
  }

  // 「录完即合」候选：已结束的录制场次（带真实文件路径），供主进程自动合并器轮询
  if (p === '/api/merge-candidates' && method === 'GET') {
    const rooms = await getRooms();
    await library.refresh(activeRecordPaths(rooms.list), false);
    const list = library.listMergeCandidates({
      after: Number(url.searchParams.get('after')) || 0,
      limit: Number(url.searchParams.get('limit')) || 20
    });
    return sendJson(res, 200, { candidates: list, now: Date.now() });
  }

  if (p === '/api/overview' && method === 'GET') {
    const [rooms, disk] = await Promise.all([getRooms(), diskInfo()]);
    const lib = library.stats();
    return sendJson(res, 200, {
      time: Date.now(),
      engineError: rooms.error,
      rooms: {
        total: rooms.list.length,
        living: rooms.list.filter((r) => r.living).length,
        recording: rooms.list.filter((r) => r.recording).length,
        monitoring: rooms.list.filter((r) => r.autoCheck).length
      },
      library: lib,
      disk
    });
  }

  // ---- 房间 ----
  if (p === '/api/rooms' && method === 'GET') {
    const rooms = await getRooms(url.searchParams.get('force') === '1');
    return sendJson(res, 200, { list: rooms.list, error: rooms.error, at: rooms.at });
  }

  if (p === '/api/rooms/resolve' && method === 'POST') {
    const body = await readBody(req);
    const urls = Array.isArray(body.urls) ? body.urls : [body.url].filter(Boolean);
    const results = [];
    for (const raw of urls) {
      const u = String(raw).trim();
      if (!u) continue;
      try {
        const info = await engineClient.resolveChannel(u);
        if (!info) {
          results.push({ input: u, ok: false, error: '识别不出这个直播间地址' });
          continue;
        }
        roomMeta.remember(info.providerId, info.channelId, { owner: info.owner || '', avatar: info.avatar || '' });
        const exists = roomsCache.list.find((r) => r.providerId === info.providerId && r.channelId === String(info.channelId));
        results.push({ input: u, ok: true, info, exists: exists ? { id: exists.id, name: exists.name } : null });
      } catch (e) {
        results.push({ input: u, ok: false, error: e.message });
      }
    }
    return sendJson(res, 200, { results });
  }

  if (p === '/api/rooms' && method === 'POST') {
    const body = await readBody(req);
    const urls = Array.isArray(body.urls) ? body.urls : [body.url].filter(Boolean);
    if (!urls.length) return sendJson(res, 400, { error: '请先填直播间地址' });
    const results = [];
    // 同一批里重复填了同一间直播间时，roomsCache 还没刷新，必须额外记一笔。
    const addedThisBatch = new Map();
    for (const raw of urls) {
      const u = String(raw).trim();
      if (!u) continue;
      try {
        const info = await engineClient.resolveChannel(u);
        if (!info) {
          results.push({ input: u, ok: false, error: '识别不出这个直播间地址' });
          continue;
        }
        roomMeta.remember(info.providerId, info.channelId, { owner: info.owner || '', avatar: info.avatar || '' });
        const dupKey = `${info.providerId}|${String(info.channelId)}`;
        const dup = roomsCache.list.find((r) => r.providerId === info.providerId && r.channelId === String(info.channelId))
          || (addedThisBatch.has(dupKey) ? { name: addedThisBatch.get(dupKey) } : null);
        if (dup) {
          results.push({ input: u, ok: false, error: `已经在录播列表里了（${dup.name}）`, exists: true });
          continue;
        }
        const args = {
          providerId: info.providerId,
          channelId: String(info.channelId),
          remarks: body.remarks || info.owner || '',
          disableAutoCheck: body.autoCheck === false,
          extra: { createTimestamp: Date.now(), avatar: info.avatar || '' }
        };
        if (body.quality) args.quality = body.quality;
        if (info.uid) args.uid = info.uid;
        const created = await engineClient.addRecorder(args);
        addedThisBatch.set(dupKey, info.owner || String(info.channelId));
        results.push({ input: u, ok: true, owner: info.owner, id: created && created.id, avatar: info.avatar });
      } catch (e) {
        results.push({ input: u, ok: false, error: e.message });
      }
    }
    await getRooms(true);
    return sendJson(res, 200, { results });
  }

  // 直连原始直播链接：把录制引擎返回的直播地址原样给播放器（FLV 由 mpegts.js 直接播放，不经 ffmpeg 转封装，延迟最低）
  const roomStream = p.match(/^\/api\/rooms\/([^/]+)\/stream$/);
  if (roomStream && method === 'POST') {
    const id = decodeURIComponent(roomStream[1]);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return sendJson(res, 400, { error: '房间 id 不合法' });
    try {
      const streamUrl = await engineClient.getStreamUrl(id);
      if (!streamUrl) return sendJson(res, 400, { error: '拿不到直播流地址（可能没在直播）' });
      return sendJson(res, 200, { url: streamUrl, protocol: liveStreamProtocol(streamUrl) });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  const roomAction = p.match(/^\/api\/rooms\/([^/]+)\/(start|stop|cut|live)$/);
  if (roomAction && method === 'POST') {
    const id = decodeURIComponent(roomAction[1]);
    const action = roomAction[2];
    // id 会拼进 HLS 缓存目录路径，先做字符集白名单，不依赖上游恰好拒绝
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return sendJson(res, 400, { error: '房间 id 不合法' });
    try {
      if (action === 'live') {
        // 兜底线路：直连原始直播地址播不出来时，才由 ffmpeg 把直播流转封装成 HLS（延迟比直连高）
        const streamUrl = await engineClient.getStreamUrl(id);
        if (!streamUrl) return sendJson(res, 400, { error: '拿不到直播流地址（可能没在直播）' });
        const key = media.hlsKeyFor('live', id);
        // 不再先跑 ffprobe 判编码（那一步会把点播拖到 0.7~15 秒），直接 -c copy 起流。
        // copy 起不来的情况（主播给的是 HEVC 之类）只在 hls.transcodeFallback 打开时才退回重编码。
        const copyOnly = (cfg.get().hls && cfg.get().hls.copyOnly) !== false;
        const session = await media.startHls(key, {
          input: streamUrl,
          inputArgs: ['-rw_timeout', '10000000', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3', '-probesize', '1048576', '-analyzeduration', '1000000'],
          outputArgs: ['-c', 'copy'],
          kind: 'live',
          label: `直播 ${id}`
        });
        // 默认不重编码；只有显式打开 hls.transcodeFallback 才会在 copy 起流失败时退回一次
        // 只在新起的进程上挂一次，避免反复点「看直播」把回调层层叠起来
        if ((!copyOnly || (cfg.get().hls && cfg.get().hls.transcodeFallback === true)) && !session._fallbackAttached) {
          session._fallbackAttached = true;
          let retried = false;
          const t0 = Date.now();
          const onExit = session.onExit;
          session.onExit = (code) => {
            if (typeof onExit === 'function') onExit(code);
            if (retried || session.stopped) return;
            if (code === 0) return;
            if (Date.now() - t0 > 30000) return;
            retried = true;
            media.startHls(key, {
              input: streamUrl,
              inputArgs: ['-rw_timeout', '10000000', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3'],
              outputArgs: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-g', '60', '-c:a', 'aac', '-b:a', '128k'],
              kind: 'live',
              label: `直播 ${id}（重编码兜底）`
            }).catch(() => {});
          };
        }
        return sendJson(res, 200, { url: `/media/hls/${key}/index.m3u8`, key, transcoded: false });
      }
      if (action === 'start') await engineClient.startRecord(id);
      else if (action === 'stop') await engineClient.stopRecord(id);
      else if (action === 'cut') await engineClient.cutRecord(id);
      await getRooms(true);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, e.code === 'HLS_LIMIT' ? 429 : 500, { error: e.message });
    }
  }

  const roomId = p.match(/^\/api\/rooms\/([^/]+)$/);
  if (roomId && method === 'PUT') {
    const id = decodeURIComponent(roomId[1]);
    const body = await readBody(req);
    const patch = {};
    if (body.remarks !== undefined) patch.remarks = body.remarks;
    if (body.autoCheck !== undefined) patch.disableAutoCheck = !body.autoCheck;
    // 房间级覆写：null 表示清除覆写、跟随全局（quality/segment/recorderType）
    if (body.quality !== undefined) patch.quality = body.quality;
    if (body.segment !== undefined) patch.segment = body.segment;
    if (body.recorderType !== undefined) patch.recorderType = body.recorderType;
    try {
      // 暂停监控前把当前卡片上的头像/名字落到本地，避免上游不再返回 liveInfo 后丢失
      if (body.autoCheck === false) {
        const cur = roomsCache.list.find((r) => r.id === id);
        if (cur) roomMeta.remember(cur.providerId, cur.channelId, { owner: cur.owner, avatar: cur.avatar });
      }
      await engineClient.updateRecorder(id, patch);
      await getRooms(true);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }
  if (roomId && method === 'DELETE') {
    const id = decodeURIComponent(roomId[1]);
    try {
      await engineClient.removeRecorder(id, url.searchParams.get('removeHistory') === '1');
      await getRooms(true);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  // ---- 视频库 ----
  if (p === '/api/videos' && method === 'GET') {
    const rooms = await getRooms();
    // 直播历史刷新只由后台循环承担（refreshAll），请求路径不再替 TTL 到期的全量刷新买单
    await library.refresh(activeRecordPaths(rooms.list), url.searchParams.get('force') === '1');
    const rawLimit = Number(url.searchParams.get('limit'));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(1000, Math.floor(rawLimit)) : 400;
    const rawOffset = Number(url.searchParams.get('offset'));
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.min(100000, Math.floor(rawOffset)) : 0;
    const { list, total } = library.queryPage({
      owner: url.searchParams.get('owner') || '',
      q: url.searchParams.get('q') || '',
      kind: url.searchParams.get('kind') || '',
      onlyRecording: url.searchParams.get('recording') === '1',
      limit,
      offset
    });
    return sendJson(res, 200, { list: attachVideoRes(list), owners: library.owners(), stats: library.stats(), total, offset, limit });
  }

  if (p === '/api/videos/owners' && method === 'GET') {
    return sendJson(res, 200, { owners: library.owners() });
  }

  const videoAction = p.match(/^\/api\/videos\/([^/]+)\/(play|follow|thumb|stop|remux|segments|frame|files)$/);
  if (videoAction) {
    const id = decodeURIComponent(videoAction[1]);
    const action = videoAction[2];
    // 播放/重试前按 TTL 刷新一次录像库：录制文件 mtime/大小变了，缓存签名才会及时过期；
    // 缓存新鲜时 refresh 直接返回，不产生磁盘扫描。
    await library.refresh(activeRecordPaths(roomsCache.list || []), false).catch(() => {});
    const session = library.getById(id);
    if (!session) return sendJson(res, 404, { error: '这个场次不在了（可能文件被移动或删除）' });

    // 回放页「合并这一场」：给出该场次真实文件路径，由主进程走同一套无损合并管线
    if (action === 'files' && method === 'GET') {
      return sendJson(res, 200, {
        id: session.id,
        owner: session.owner,
        title: session.title,
        dir: session.dir,
        files: (session.files || []).map((f) => ({ name: f.name, path: f.path, size: f.size })),
      });
    }

    // 分段秒开：直接给出按序分段清单，播放器逐段走 /media/raw Range 播放，无需整场转封装。
    if (action === 'segments' && method === 'GET') {
      const list = await playbackApi.buildSegmentPlaylist(session, media.probe);
      if (!list) return sendJson(res, 404, { error: '这个场次没有可播放的分段' });
      return sendJson(res, 200, list);
    }

    // 单帧截图下载：从指定分段的指定秒数截 JPG，避开渲染层跨域 canvas 污染问题。
    if (action === 'frame' && method === 'GET') {
      const idx = Number(url.searchParams.get('file') || 0);
      const file = session.files[idx];
      if (!file) return sendJson(res, 404, { error: '分段不存在' });
      const cacheDir = cfg.get().cacheDir;
      const frameDir = media.ensureDir(path.join(cacheDir, 'frames'));
      const name = `${session.id}-${idx}-${Math.max(0, Math.round(Number(url.searchParams.get('t')) || 0))}.jpg`;
      const out = safeJoin(frameDir, name);
      if (!out) return sendJson(res, 400, { error: '不合法的文件名' });
      const err = await playbackApi.captureFrame({ ffmpegPath: cfg.ffmpegPath(), file: file.path, atSec: url.searchParams.get('t'), out });
      if (err) return sendJson(res, 500, { error: `截图失败：${err}` });
      return media.sendFile(req, res, out, { contentType: 'image/jpeg', download: `${session.owner || '录播'}-${idx}.jpg`, cacheControl: 'public, max-age=86400' });
    }

    if (action === 'thumb' && method === 'GET') {
      const file = await media.ensureThumb(session);
      if (!file) return sendJson(res, 404, { error: '生成封面失败' });
      // 录制中场次的封面会随录制推进刷新，不能让浏览器长缓存住开头的旧图
      return media.sendFile(req, res, file, {
        contentType: 'image/jpeg',
        cacheControl: session.recording ? 'no-cache' : 'public, max-age=86400'
      });
    }

    if (action === 'stop' && method === 'POST') {
      stopHlsAndCleanup(media.hlsKeyFor('follow', id));
      stopHlsAndCleanup(media.hlsKeyFor('live', id));
      return sendJson(res, 200, { ok: true });
    }

    if (action === 'play' && method === 'GET') {
      // 单文件 MP4（典型：合并成品）本来就是 h264/aac，直接播原文件，跳过整场重转
      if (session.files.length === 1) {
        const f = session.files[0];
        if (path.extname(f.path).toLowerCase() === '.mp4') {
          const info = await media.probe(f.path);
          if (info.ok && info.hasVideo && info.vcodec === 'h264' && (!info.acodec || info.acodec === 'aac')) {
            return sendJson(res, 200, { mode: 'mp4', url: `/media/raw/${session.id}?file=0`, size: f.size, ready: true, direct: true });
          }
        }
      }
      const state = await media.mp4State(session);
      if (state.ready) {
        // 带上版本号：播放器锁定这一刻的成品，录制中再次重转不会换掉它脚下的文件
        const v = state.meta && state.meta.file ? `?v=${encodeURIComponent(state.meta.file)}` : '';
        return sendJson(res, 200, { mode: 'mp4', url: `/media/mp4/${session.id}${v}`, size: state.size, ready: true });
      }
      const job = media.enqueueRemux(session);
      return sendJson(res, 200, {
        mode: 'mp4',
        url: `/media/mp4/${session.id}`,
        ready: false,
        job: { status: job.status, error: job.error, startedAt: job.startedAt, canRetry: !!job.canRetry, retryAfterMs: job.retryAfterMs || 0, progress: job.progress || null }
      });
    }

    // 手动重试转封装：失败后服务端会冷静 10 分钟不再自动重转，这里给前端一个按钮直接用
    if (action === 'remux' && method === 'POST') {
      const job = media.retryRemux(session);
      return sendJson(res, 200, { ok: true, job: { status: job.status, error: job.error, startedAt: job.startedAt, progress: job.progress || null } });
    }

    if (action === 'follow' && method === 'POST') {
      const file = session.recordingFile || (session.files[session.files.length - 1] && session.files[session.files.length - 1].path);
      if (!file) return sendJson(res, 400, { error: '这个场次没有可跟读的文件' });
      const key = media.hlsKeyFor('follow', session.id);
      // 已录内容的平均码率（字节/秒），跟录时按这个速度跟随
      const elapsedSec = Math.max(5, (Date.now() - (session.startMs || Date.now())) / 1000);
      const bitrate = Math.min(20 * 1024 * 1024, Math.max(200 * 1024, Math.round(session.totalSize / elapsedSec)));
      // 跟录同样只做 -c copy：录制文件本来就是 h264/aac，重编码只会更慢更吃 CPU
      try {
        await media.startHls(key, {
          input: 'pipe:0',
          inputArgs: ['-f', 'flv', '-probesize', '1048576', '-analyzeduration', '1000000'],
          outputArgs: ['-c', 'copy'],
          kind: 'follow',
          label: `跟录 ${session.owner} / ${session.title}`,
          tailFile: file,
          // 目录用于录制切段时自动续读下一段，跟录不会因为 90 分钟切段而中断
          tailDir: session.dir,
          rateLimitBps: bitrate
        });
      } catch (e) {
        if (e.code === 'HLS_LIMIT') return sendJson(res, 429, { error: e.message });
        throw e;
      }
      return sendJson(res, 200, { url: `/media/hls/${key}/index.m3u8`, key, transcoded: false, file, bitrate });
    }
  }

  const hlsStop = p.match(/^\/api\/hls\/([A-Za-z0-9_-]+)\/stop$/);
  if (hlsStop && method === 'POST') {
    const stopped = stopHlsAndCleanup(hlsStop[1]);
    return sendJson(res, 200, { ok: true, key: hlsStop[1], stopped });
  }

  if (p === '/api/hls' && method === 'GET') {
    return sendJson(res, 200, { list: media.listHls() });
  }

  // 回放与缓存设置：只读展示占用 / 调整受控参数 / 一键清理预览缓存（不动录制原片）
  if (p === '/api/cache' && method === 'GET') {
    const c = cfg.get();
    const settings = {
      mp4MaxBytes: (c.cache && c.cache.mp4MaxBytes) || 0,
      remuxConcurrency: c.remuxConcurrency || 2,
      hlsMaxSessions: (c.hls && c.hls.maxSessions) || 4,
      hlsSegmentSeconds: (c.hls && c.hls.segmentSeconds) || 3,
      hlsListSize: (c.hls && c.hls.listSize) || 12,
    };
    return sendJson(res, 200, await playbackApi.describeCache(c.cacheDir, settings));
  }

  if (p === '/api/cache' && method === 'PUT') {
    const body = await readBody(req);
    const applied = cfg.updateSettings({
      cache: { mp4MaxBytes: body.mp4MaxBytes },
      remuxConcurrency: body.remuxConcurrency,
      hls: { maxSessions: body.hlsMaxSessions, segmentSeconds: body.hlsSegmentSeconds, listSize: body.hlsListSize },
    });
    // 并发额度变化后立即重排转封装队列与 HLS 会话上限
    media.setActiveRecordingCount(media.getActiveRecordingCount(), true);
    return sendJson(res, 200, { ok: true, settings: {
      mp4MaxBytes: applied.cache.mp4MaxBytes,
      remuxConcurrency: applied.remuxConcurrency,
      hlsMaxSessions: applied.hls.maxSessions,
      hlsSegmentSeconds: applied.hls.segmentSeconds,
      hlsListSize: applied.hls.listSize,
    } });
  }

  if (p === '/api/cache/clear' && method === 'POST') {
    const body = await readBody(req);
    const result = await playbackApi.clearCache(cfg.get().cacheDir, body.scope || 'all', {
      activeRemuxIds: media.activeRemuxSessionIds(),
    });
    return sendJson(res, 200, { ok: true, ...result });
  }

  return sendJson(res, 404, { error: '没有这个接口' });
}

// 等文件出现（ffmpeg 写出第一个分片/播放列表需要一点点时间）
// 以前是直接 404「分片还没生成」，hls.js 会当成网络错误退避重试，手机上就是「点了等半天」。
// 现在由服务端短暂等一下再返回，客户端一次请求就能拿到。探测走异步，不占事件循环。
async function waitForFile(file, isAlive, timeoutMs) {
  const t0 = Date.now();
  for (;;) {
    try {
      await fs.promises.access(file);
      return true;
    } catch (e) { /* 还没出现 */ }
    if (Date.now() - t0 >= timeoutMs) return false;
    if (isAlive && !isAlive()) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function handleMedia(req, res, url) {
  const p = url.pathname;

  const mp4 = p.match(/^\/media\/mp4\/([A-Za-z0-9_-]+)$/);
  if (mp4) {
    const session = library.getById(mp4[1]);
    if (!session) return sendJson(res, 404, { error: '场次不存在' });
    // 版本锁定：播放期间即使出了新成品，也继续服务播放器手里这一版；
    // 这一版真被清掉了（超出保留窗口）才回退到最新，避免直接 404 把播放打死
    const pinned = media.mp4VersionPath(url.searchParams.get('v'));
    if (pinned) return media.sendFile(req, res, pinned, { contentType: 'video/mp4' });
    const state = await media.mp4State(session);
    if (!state.ready) {
      const job = media.remuxJob(session.id);
      return sendJson(res, 202, { error: '还在转封装', job: job ? { status: job.status, error: job.error, progress: job.progress || null } : null });
    }
    return media.sendFile(req, res, state.file, { contentType: 'video/mp4' });
  }

  const raw = p.match(/^\/media\/raw\/([A-Za-z0-9_-]+)$/);
  if (raw) {
    const session = library.getById(raw[1]);
    if (!session) return sendJson(res, 404, { error: '场次不存在' });
    const idx = Number(url.searchParams.get('file') || 0);
    const file = session.files[idx];
    if (!file) return sendJson(res, 404, { error: '文件不存在' });
    const ext = path.extname(file.path).toLowerCase();
    const type = ext === '.mp4' ? 'video/mp4' : ext === '.ts' ? 'video/mp2t' : 'video/x-flv';
    return media.sendFile(req, res, file.path, { contentType: type, download: url.searchParams.get('download') === '1' ? file.name : null });
  }

  const hls = p.match(/^\/media\/hls\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+)$/);
  if (hls) {
    const key = hls[1];
    const name = hls[2];
    media.touchHls(key);
    const dir = path.join(cfg.get().cacheDir, 'hls', key);
    // resolve+relative 判定，杜绝 startsWith 前缀反模式
    const file = safeJoin(dir, name);
    if (!file) return sendJson(res, 404, { error: '没有这个媒体文件' });

    const exists = await fs.promises.access(file).then(() => true, () => false);
    if (!exists) {
      const isM3u8 = name.endsWith('.m3u8');
      // 只有播放列表值得等（ffmpeg 刚要写出第一份）；分片缺了就是真没了，立刻 404 让客户端跳过
      const ok = isM3u8
        ? await waitForFile(file, () => {
            const s = media.hlsSession(key);
            return !!(s && s.alive !== false);
          }, 3000)
        : false;
      if (!ok) {
        const s = media.hlsSession(key);
        if (isM3u8 && s && !s.alive) return sendJson(res, 503, { error: s.error || '推流已结束' });
        return sendJson(res, 404, { error: '分片还没生成' });
      }
    }

    let size = 0;
    try {
      size = (await fs.promises.stat(file)).size;
    } catch (e) {
      return sendJson(res, 404, { error: '分片读取失败' });
    }
    const type = name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t';
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': String(size),
      'Cache-Control': 'no-store',
      Vary: 'Accept-Encoding'
    });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    // 客户端_abort_（hls.js 重试/换流）时关流：泄漏句柄会在 Windows 上顶住
    // ffmpeg 写播放列表的 rename，播放列表停更 → 手机全程 404 卡死
    res.on('close', () => stream.destroy());
    return stream.pipe(res);
  }

  return sendJson(res, 404, { error: '没有这个媒体文件' });
}

// 媒体流跨域白名单：桌面窗口可能是 dev server（http://localhost:5173）或打包后的 file://（Origin: null），
// 与录播服务回环随机端口不同源；mpegts.js / hls.js 用 fetch/XHR 拉流必须要有 CORS 响应头。
// 只对本地来源回显，绝不回通配 *，任意外部网页仍然读不到媒体；/api/* 维持不放开，只走主进程 IPC。
function allowedMediaOrigin(origin) {
  if (!origin) return '';
  if (origin === 'null') return origin;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]') return origin;
  } catch (e) { /* 非法 Origin 不回显 */ }
  return '';
}

function applyMediaCors(req, res) {
  const origin = allowedMediaOrigin(req.headers.origin);
  if (!origin) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  return true;
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (e) {
    return sendJson(res, 400, { error: '请求地址不合法' });
  }
  try {
    // /api/* 不放开跨域；只有 /media/* 对本地来源回显 CORS，供 mpegts.js / hls.js 直读媒体流
    const isMediaPath = url.pathname.startsWith('/media/');
    if (isMediaPath) applyMediaCors(req, res);
    if (req.method === 'OPTIONS') {
      if (isMediaPath) {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' });
        return res.end();
      }
      res.writeHead(204);
      return res.end();
    }
    if (!hostAllowed(req)) {
      return sendJson(res, 403, { error: 'Host 不被允许' });
    }
    if (!sameOriginWriteAllowed(req)) {
      return sendJson(res, 403, { error: '跨站写请求被拒绝' });
    }
    if (!authorized(req, url)) {
      return sendJson(res, 401, { error: '需要访问口令' });
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/media/')) return await handleMedia(req, res, url);
    // 本服务只给桌面 App 提供本机 API 与媒体流，不再托管任何网页或合并面板。
    return sendJson(res, 404, { error: '录播服务只提供本机 API 与媒体流' });
  } catch (e) {
    if (!res.headersSent) sendJson(res, 500, { error: e.message || '服务器内部错误' });
    else res.destroy();
  }
});

const c = cfg.get();
server.on('error', (e) => {
  console.error(`[recording-console] 主服务启动失败（${c.host}:${c.port}）：${e.message}`);
  shutdown('server error', 1);
});
server.listen(c.port, c.host, () => {
  const addr = server.address();
  const livePort = addr && typeof addr === 'object' ? addr.port : c.port;
  cfg.get().port = livePort;
  console.log(`[recording-console] 已启动  http://127.0.0.1:${livePort}`);
  console.log(`[recording-console] 录制引擎: ${c.engine.base}`);
  // 主进程靠这一行拿到动态端口。
  console.log(`__RECORDING_CONSOLE_READY__ ${JSON.stringify({ port: livePort, host: c.host })}`);
  startLoop();
});

// ---------------- 优雅退出 ----------------
// 退出前清理所有 ffmpeg 子进程，不留孤儿继续吃 CPU/上行带宽。
// uncaughtException/unhandledRejection 记录后走同一退出路径（带病继续跑是大厂明确禁止的模式）。
let shuttingDown = false;
function shutdown(reason, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[recording-console] 退出：${reason}`);
  if (loopTimer) clearTimeout(loopTimer);
  try {
    server.close();
  } catch (e) { /* ignore */ }
  try {
    media.shutdownAll();
  } catch (e) { /* ignore */ }
  try {
    library.closeWatchers();
  } catch (e) { /* ignore */ }
  // 给日志/连接一点收尾时间，然后强制退出（media 里还有未 unref 的定时器）
  setTimeout(() => process.exit(code), 1500);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('message', (m) => {
  if (m === 'shutdown') shutdown('IPC shutdown');
});
process.on('disconnect', () => {
  shutdown('IPC disconnect', 0);
});
process.on('exit', () => {
  // 最后一道兜底：任何退出路径都同步杀掉仍在册的子进程
  try {
    media.shutdownAll();
  } catch (e) { /* ignore */ }
  try {
    roomMeta.flush();
  } catch (e) { /* ignore */ }
  // 退出前尽量把未落盘的录像库索引刷一次（不阻塞退出）
  try {
    library.flushIndex().catch(() => {});
  } catch (e) { /* ignore */ }
});
process.on('uncaughtException', (e) => {
  console.error('[recording-console] uncaught:', (e && e.stack) || e);
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (e) => {
  // 后台扫描/网络请求偶发 reject 不应直接杀掉整个面板；记录完整堆栈到日志，服务继续运行
  console.error('[recording-console] unhandledRejection（仅记录不退出）:', (e && e.stack) || e);
});
