'use strict';
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const blt = require('./blt');
const { shortId, normPath, stripPart, Lru } = require('./util');

const VIDEO_EXT = new Set(['.flv', '.mp4', '.ts', '.mkv', '.mov', '.m4v']);

function parseSessionName(nameNoExt) {
  const base = stripPart(nameNoExt);
  const m = base.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2})-(\d{2})-(\d{2})-(\d{3})\s*(.*)$/);
  if (m) {
    const [, Y, Mo, D, h, mi, s, ms, title] = m;
    const startMs = new Date(+Y, +Mo - 1, +D, +h, +mi, +s, +ms).getTime();
    return { base, startMs, title: (title || '').trim() };
  }
  // 合并成品：标题_2026-12-06_005823
  const m2 = base.match(/^(.*?)_(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})$/);
  if (m2) {
    const [, title, Y, Mo, D, h, mi, s] = m2;
    const startMs = new Date(+Y, +Mo - 1, +D, +h, +mi, +s, 0).getTime();
    return { base, startMs, title: (title || '').trim() };
  }
  return { base, startMs: null, title: base };
}

function sessionIdFor(dir, base) {
  return shortId(normPath(dir) + '|' + base);
}

// ---------------- 扫描 ----------------
let cache = { at: 0, sessions: [], byId: new Map(), roots: [] };
let scanning = null;

// 注意：扫描改成异步（fs.promises）了。以前 readdirSync + statSync 全同步，
// 每 20 秒把事件循环占死 70~80ms，HLS 分片请求就得跟着排队（手机上就是一顿）
async function listDirs(dir) {
  try {
    const list = await fs.promises.readdir(dir, { withFileTypes: true });
    return list.filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (e) {
    return [];
  }
}

async function listVideoFiles(dir) {
  try {
    const list = await fs.promises.readdir(dir, { withFileTypes: true });
    return list.filter((d) => d.isFile() && VIDEO_EXT.has(path.extname(d.name).toLowerCase())).map((d) => d.name);
  } catch (e) {
    return [];
  }
}

async function statOrNull(file) {
  try {
    return await fs.promises.stat(file);
  } catch (e) {
    return null;
  }
}

// 扫描目录时并发 stat，避免大库里成百上千个文件串行等待。
// 并发上限保持保守，轮询期间不和 HLS/ffprobe 抢太多 I/O。
const STAT_CONCURRENCY = 16;
async function statFilesConcurrent(paths) {
  const out = new Array(paths.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(STAT_CONCURRENCY, paths.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= paths.length) return;
      out[i] = await statOrNull(paths[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---------------- 把同一场直播的碎片合成一场 ----------------
// 断流重连时 biliLive-tools 会另起一个文件（名字里的时间戳变了），
// 于是一场直播会散成几十个「一分钟」的小片段。这里按「同一主播 + 时间挨着 + 标题一致」
// 把它们重新收成一场，避免视频列表一长溜。
const DEFAULT_SESSION_GAP_MS = 30 * 60 * 1000;
const SAME_TITLE_GAP_MS = 5 * 60 * 1000;

function sessionGapMs() {
  const n = Number(cfg.get().sessionGapMs);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SESSION_GAP_MS;
}

const normTitle = (t) => String(t || '').replace(/\s+/g, '').toLowerCase();

function clusterParts(groups, ownerDir, liveIndex) {
  const parts = [];
  for (const [base, g] of groups) {
    if (!g.files.length) continue;
    g.files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    const newest = g.files.reduce((m, f) => Math.max(m, f.mtimeMs), 0);
    const startMs = g.parsed.startMs || newest;
    parts.push({
      base,
      title: g.parsed.title || '',
      files: g.files,
      startMs,
      endMs: Math.max(startMs, newest),
      liveId: (liveIndex && liveIndex.get(historyKey(ownerDir, base))) || null
    });
  }
  parts.sort((a, b) => a.startMs - b.startMs || a.base.localeCompare(b.base));

  const gap = sessionGapMs();
  const clusters = [];
  let cur = null;
  for (const p of parts) {
    if (cur) {
      const idleMs = p.startMs - cur.endMs;
      const sameTitle = normTitle(cur.title) === normTitle(p.title);
      let merge;
      if (cur.liveId && p.liveId) {
        // 录制历史里有直播 ID：同一个 ID 就是同一场，隔多久都并；
        // 不同 ID 就是主播下播又上播，哪怕挨着也别并
        merge = cur.liveId === p.liveId;
      } else {
        // 没有直播 ID 时退回「时间挨着 + 标题一致」的近似判断
        merge = idleMs <= gap && (sameTitle || idleMs <= SAME_TITLE_GAP_MS);
      }
      if (merge) {
        cur.parts.push(p);
        cur.endMs = Math.max(cur.endMs, p.endMs);
        if (!cur.title) cur.title = p.title;
        if (!cur.liveId) cur.liveId = p.liveId;
        continue;
      }
    }
    cur = { title: p.title, startMs: p.startMs, endMs: p.endMs, liveId: p.liveId, parts: [p] };
    clusters.push(cur);
  }
  clusters.sort((a, b) => b.startMs - a.startMs);
  return clusters;
}

function buildRecordSession(ownerDir, platform, owner, cluster, activeRecordPaths, now) {
  const files = [];
  let recordedMs = 0;
  cluster.parts.forEach((p, i) => {
    const next = cluster.parts[i + 1];
    const cap = Math.max(p.startMs, next ? Math.min(p.endMs, next.startMs) : p.endMs);
    recordedMs += Math.max(0, cap - p.startMs);
    for (const f of p.files) files.push({ ...f, startMs: p.startMs });
  });
  files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));

  const totalSize = files.reduce((s, f) => s + f.size, 0);
  const latestMtime = files.reduce((m, f) => Math.max(m, f.mtimeMs), 0);
  const first = cluster.parts[0];
  const recording =
    files.some((f) => activeRecordPaths.has(normPath(f.path))) ||
    (now - latestMtime < 120000 && files.some((f) => f.name.toLowerCase().endsWith('.flv')));
  return {
    id: sessionIdFor(ownerDir, first.base),
    kind: 'record',
    platform,
    owner,
    title: cluster.title || first.base,
    base: first.base,
    bases: cluster.parts.map((p) => p.base),
    dir: ownerDir,
    startMs: cluster.startMs,
    endMs: cluster.endMs,
    recordedSec: Math.round(recordedMs / 1000),
    segments: cluster.parts.length,
    files,
    totalSize,
    latestMtime,
    recording,
    recordingFile: files.find((f) => activeRecordPaths.has(normPath(f.path)))?.path || null,
    merged: false
  };
}

async function scanOnce(activeRecordPaths, liveIndex) {
  const c = cfg.get();
  const now = Date.now();
  const sessions = [];
  const roots = [];

  for (const root of c.recordRoots) {
    if (!fs.existsSync(root)) continue;
    roots.push(root);
    const platform = path.basename(root);
    for (const owner of await listDirs(root)) {
      const ownerDir = path.join(root, owner);
      if (normPath(ownerDir) === normPath(c.mergedDir)) continue;
      const files = await listVideoFiles(ownerDir);
      if (!files.length) continue;
      const groups = new Map();
      const stats = await statFilesConcurrent(files.map((name) => path.join(ownerDir, name)));
      for (let fi = 0; fi < files.length; fi++) {
        const name = files[fi];
        const st = stats[fi];
        if (!st) continue;
        const ext = path.extname(name);
        const nameNoExt = name.slice(0, name.length - ext.length);
        const parsed = parseSessionName(nameNoExt);
        const key = parsed.base;
        if (!groups.has(key)) groups.set(key, { parsed, files: [] });
        groups.get(key).files.push({
          name,
          path: path.join(ownerDir, name),
          size: st.size,
          mtimeMs: st.mtimeMs,
          part: /_PART\d{2,}$/i.test(nameNoExt) ? nameNoExt.slice(nameNoExt.length - 7) : null
        });
      }
      for (const cluster of clusterParts(groups, ownerDir, liveIndex)) {
        sessions.push(buildRecordSession(ownerDir, platform, owner, cluster, activeRecordPaths, now));
      }
    }
  }

  // 合并成品
  if (c.mergedDir && fs.existsSync(c.mergedDir)) {
    roots.push(c.mergedDir);
    const mergedFiles = await listVideoFiles(c.mergedDir);
    const mergedStats = await statFilesConcurrent(mergedFiles.map((name) => path.join(c.mergedDir, name)));
    for (let mi = 0; mi < mergedFiles.length; mi++) {
      const name = mergedFiles[mi];
      const ext = path.extname(name);
      const nameNoExt = name.slice(0, name.length - ext.length);
      const parsed = parseSessionName(nameNoExt);
      const full = path.join(c.mergedDir, name);
      const st = mergedStats[mi];
      if (!st) continue;
      sessions.push({
        id: sessionIdFor(c.mergedDir, parsed.base),
        kind: 'merged',
        platform: '合并成品',
        owner: '合并成品',
        title: parsed.title || parsed.base,
        base: parsed.base,
        dir: c.mergedDir,
        startMs: parsed.startMs || st.mtimeMs,
        files: [{ name, path: full, size: st.size, mtimeMs: st.mtimeMs, part: null }],
        totalSize: st.size,
        latestMtime: st.mtimeMs,
        recording: false,
        recordingFile: null,
        merged: true
      });
    }
  }

  sessions.sort((a, b) => (b.startMs || b.latestMtime) - (a.startMs || a.latestMtime));
  const byId = new Map(sessions.map((s) => [s.id, s]));
  return { sessions, byId, roots };
}

let scanPending = null;
async function refresh(activeRecordPaths = new Set(), force = false) {
  const c = cfg.get();
  // 用 at 判断缓存是否新鲜，不能再用 sessions.length：空库时列表永远为 0，
  // 会让每个轮询请求都触发一次全量重扫。
  if (!force && cache.at && Date.now() - cache.at < c.scanIntervalMs) return cache;
  if (scanning) {
    // 扫描进行中又来了 force：记下来，当前这轮结束后立刻再扫一次，
    // 否则 /api/rescan 会拿到扫描开始前的旧结果。
    if (force) scanPending = { activeRecordPaths };
    return scanning;
  }
  scanning = (async () => {
    try {
      let paths = activeRecordPaths;
      for (;;) {
        const r = await scanOnce(paths, liveIndex());
        cache = { at: Date.now(), ...r };
        if (!scanPending) break;
        paths = scanPending.activeRecordPaths;
        scanPending = null;
      }
      return cache;
    } catch (e) {
      scanPending = null;
      throw e;
    } finally {
      scanning = null;
    }
  })();
  return scanning;
}

// ---------------- 直播历史（把文件对应到具体那一场直播） ----------------
let historyMap = new Map(); // key: normPath(dir)+'|'+base -> record
let historyAt = 0;
let historyRefreshing = null;
let historyPending = null;
// 增量同步状态：引擎进程代次 epoch（变化或引擎不支持则全量重拉）与每个房间的版本号
let historyEpoch = '';
let historyRoomRev = new Map(); // 'platform|channelId' -> revision

function historyKey(dir, base) {
  return normPath(dir) + '|' + String(base).toLowerCase();
}

function applyHistoryRecord(targetMap, rec) {
  if (!rec || !rec.video_file) return;
  const dir = path.dirname(rec.video_file);
  const nameNoExt = path.basename(rec.video_file, path.extname(rec.video_file));
  const base = stripPart(nameNoExt);
  targetMap.set(historyKey(dir, base), {
    id: rec.id,
    liveId: rec.live_id,
    title: rec.title,
    liveStartMs: rec.live_start_time,
    recordStartMs: rec.record_start_time,
    recordEndMs: rec.record_end_time,
    durationSec: rec.video_duration,
    danmaNum: rec.danma_num,
    interactNum: rec.interact_num,
    videoFile: rec.video_file
  });
}

// 全量拉一个房间（最多 3 页×200 条，兼容旧版无 revision/epoch 的引擎）
async function fetchRoomHistoryFull(r, targetMap) {
  let meta = null;
  for (let page = 1; page <= 3; page++) {
    const res = await blt.recordHistory(r.channelId, r.providerId, { page, pageSize: 200 });
    const list = (res && res.list) || [];
    const pagination = res && res.pagination;
    if (res && typeof res.revision === 'number' && res.epoch) meta = { revision: res.revision, epoch: res.epoch };
    for (const rec of list) applyHistoryRecord(targetMap, rec);
    const total = pagination && pagination.total;
    if (!list.length || list.length < 200 || (total && page * 200 >= total)) break;
  }
  return meta;
}

// 增量拉一个房间：只取 rev > sinceRev 的新增/更新记录；引擎不支持时返回 null 触发全量
async function fetchRoomHistorySince(r, targetMap, sinceRev) {
  const res = await blt.recordHistory(r.channelId, r.providerId, { page: 1, pageSize: 1000, sinceRev });
  if (!res || typeof res.revision !== 'number' || !res.epoch) return null;
  for (const rec of res.list || []) applyHistoryRecord(targetMap, rec);
  return { revision: res.revision, epoch: res.epoch };
}

// 把「文件 -> 那一场直播的 live_id」铺成一张索引，供扫描时按场次归并
function liveIndex() {
  const map = new Map();
  for (const [k, h] of historyMap) {
    if (h && h.liveId) map.set(k, String(h.liveId));
  }
  return map;
}

async function refreshHistory(rooms, force = false) {
  const c = cfg.get();
  if (!force && historyAt && Date.now() - historyAt < c.historyIntervalMs) return historyMap;
  if (historyRefreshing) {
    if (force) historyPending = rooms;
    return historyRefreshing;
  }
  // 与 refresh 同理：用微任务链保证状态标记先赋值、后清理，
  // 并且无论成功失败都会清理，避免一次异常把历史刷新永久卡死。
  historyRefreshing = (async () => {
    try {
      let targetRooms = rooms;
      let modeFull = force || !historyEpoch || historyRoomRev.size === 0;
      for (;;) {
        const next = modeFull ? new Map() : new Map(historyMap);
        let nextEpoch = modeFull ? '' : historyEpoch;
        const nextRev = modeFull ? new Map() : new Map(historyRoomRev);
        let fallbackFull = false;
        // 房间级限并发（3）：以前逐房间串行，房间多时一轮要几十秒
        let nextRoom = 0;
        const workers = Array.from({ length: Math.min(3, targetRooms.length) }, async () => {
          for (;;) {
            if (fallbackFull) return;
            const i = nextRoom++;
            if (i >= targetRooms.length) return;
            const r = targetRooms[i];
            const rkey = `${r.providerId}|${r.channelId}`;
            try {
              if (!modeFull && nextRev.has(rkey)) {
                const res = await fetchRoomHistorySince(r, next, nextRev.get(rkey));
                if (!res || res.epoch !== nextEpoch) {
                  // 引擎重启/历史重置/旧版引擎：退回全量重建
                  fallbackFull = true;
                  return;
                }
                nextRev.set(rkey, res.revision);
              } else {
                const meta = await fetchRoomHistoryFull(r, next);
                if (meta) {
                  if (meta.epoch) nextEpoch = meta.epoch;
                  nextRev.set(rkey, meta.revision);
                }
              }
            } catch (e) {
              /* 单个房间失败不影响整体；保持旧数据与旧版本号，下一轮重试 */
            }
          }
        });
        await Promise.all(workers);
        if (fallbackFull) {
          modeFull = true;
          continue;
        }
        historyMap = next;
        historyEpoch = nextEpoch;
        historyRoomRev = nextEpoch ? nextRev : new Map();
        historyAt = Date.now();
        if (!historyPending) break;
        targetRooms = historyPending;
        historyPending = null;
        modeFull = true;
      }
      return historyMap;
    } catch (e) {
      historyPending = null;
      throw e;
    } finally {
      historyRefreshing = null;
    }
  })();
  return historyRefreshing;
}

function historyOf(session) {
  const bases = session.bases && session.bases.length ? session.bases : [session.base];
  for (const b of bases) {
    const h = historyMap.get(historyKey(session.dir, b));
    if (h) return h;
  }
  return null;
}

function decorate(session) {
  const h = historyOf(session);
  const startMs = session.startMs || (h && (h.liveStartMs || h.recordStartMs)) || session.latestMtime;
  const endMs = session.endMs || (h && h.recordEndMs) || null;
  // 注意：录制历史里的 video_duration 只是「那一个文件」的时长，
  // 一场直播并了 N 段之后不能拿它当整场时长，这里只单段时才用。
  let durationSec = session.files.length === 1 && h && h.durationSec ? h.durationSec : null;
  if (!durationSec && session.recording && startMs) durationSec = Math.max(0, Math.round((Date.now() - startMs) / 1000));
  if (!durationSec && endMs && startMs) durationSec = Math.round((endMs - startMs) / 1000);
  return {
    id: session.id,
    kind: session.kind,
    platform: session.platform,
    owner: session.owner,
    title: session.title,
    dir: session.dir,
    startMs,
    endMs,
    durationSec,
    recordedSec: session.recordedSec || null,
    segments: session.segments || session.files.length,
    fileCount: session.files.length,
    totalSize: session.totalSize,
    latestMtime: session.latestMtime,
    recording: session.recording,
    recordingFile: session.recordingFile,
    merged: session.merged,
    live: h
      ? {
          id: h.id,
          liveId: h.liveId,
          title: h.title,
          danmaNum: h.danmaNum,
          interactNum: h.interactNum,
          recordStartMs: h.recordStartMs,
          recordEndMs: h.recordEndMs
        }
      : null,
    files: session.files.map((f) => ({ name: f.name, size: f.size, mtimeMs: f.mtimeMs, part: f.part, startMs: f.startMs || session.startMs }))
  };
}

function queryPage({ owner = '', q = '', kind = '', onlyRecording = false, limit = 400, offset = 0 } = {}) {
  const kw = q.trim().toLowerCase();
  const out = [];
  let total = 0;
  for (const s of cache.sessions) {
    if (owner && s.owner !== owner) continue;
    if (kind && s.kind !== kind) continue;
    if (onlyRecording && !s.recording) continue;
    if (kw) {
      // 搜索框提示支持“日期”，把开播日期也纳入服务端匹配（YYYY-MM-DD）。
      const d = new Date(s.startMs || s.latestMtime || 0);
      const p = (n) => String(n).padStart(2, '0');
      const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
      const hay = `${s.owner} ${s.title} ${s.base} ${s.platform} ${date}`.toLowerCase();
      if (!hay.includes(kw)) continue;
    }
    total++;
    if (total <= offset) continue;
    if (out.length < limit) out.push(decorate(s));
  }
  return { list: out, total };
}

function query(opts = {}) {
  return queryPage(opts).list;
}

function getById(id) {
  const s = cache.byId.get(id);
  return s || null;
}

function owners() {
  const map = new Map();
  for (const s of cache.sessions) {
    if (s.kind !== 'record') continue;
    const cur = map.get(s.owner) || { owner: s.owner, platform: s.platform, sessions: 0, size: 0, recording: false, latest: 0 };
    cur.sessions += 1;
    cur.size += s.totalSize;
    cur.recording = cur.recording || s.recording;
    cur.latest = Math.max(cur.latest, s.startMs || s.latestMtime);
    map.set(s.owner, cur);
  }
  return [...map.values()].sort((a, b) => b.latest - a.latest);
}

function stats() {
  const now = Date.now();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  let totalSize = 0;
  let todaySize = 0;
  let todayCount = 0;
  let recordingCount = 0;
  for (const s of cache.sessions) {
    totalSize += s.totalSize;
    if (s.recording) recordingCount++;
    const st = s.startMs || s.latestMtime;
    if (st >= todayStart.getTime()) {
      todaySize += s.totalSize;
      todayCount++;
    }
  }
  return {
    sessions: cache.sessions.length,
    totalSize,
    todaySize,
    todayCount,
    recordingCount,
    scannedAt: cache.at,
    stale: now - cache.at > cfg.get().scanIntervalMs * 3
  };
}

module.exports = {
  refresh,
  refreshHistory,
  query,
  queryPage,
  getById,
  decorate,
  owners,
  stats,
  parseSessionName,
  historyKey,
  get cache() {
    return cache;
  }
};
