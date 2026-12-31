'use strict';
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const engineClient = require('./engineClient');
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

// 场次元数据 sidecar（录制引擎在文件创建/完成时写入的 <video>.meta.json）：
// 即使历史表为空/引擎重启，也能拿到 liveId、标题与起止时间用于场次归并。
async function readSidecarFor(dir, name) {
  try {
    const raw = await fs.promises.readFile(path.join(dir, name + '.meta.json'), 'utf8');
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object') return null;
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
    return {
      liveId: j.liveId == null || j.liveId === '' ? null : String(j.liveId),
      title: typeof j.title === 'string' ? j.title : '',
      owner: typeof j.owner === 'string' ? j.owner : '',
      platform: typeof j.platform === 'string' ? j.platform : '',
      liveStartMs: num(j.liveStartTime),
      recordStartMs: num(j.recordStartTime),
      recordEndMs: num(j.recordEndTime),
      durationSec: num(j.durationSec),
      status: typeof j.status === 'string' ? j.status : '',
      // 录制完成时引擎预热好的封面（dataDir/thumbs/<sha1>.jpg），供 media.ensureThumb 直接复用
      thumb: typeof j.thumb === 'string' && j.thumb ? j.thumb : null
    };
  } catch (e) {
    return null;
  }
}

async function readSidecarsConcurrent(dir, names) {
  const out = new Array(names.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(8, names.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= names.length) return;
      out[i] = await readSidecarFor(dir, names[i]);
    }
  });
  await Promise.all(workers);
  return out;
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

// ---------------- 录像库元数据索引（增量扫描 + 持久化） ----------------
// 目录自身的 mtime 在文件新增/删除/重命名时会变；mtime 没变就复用整目录的视频文件条目，
// 不再对每个文件逐个 stat。Windows 上原地写文件（录制中增长）不会更新目录 mtime，
// 所以 activeRecordPaths 所在目录始终绕过缓存重新 stat；另设 indexMaxAgeMs 兜底过期。
// 索引落盘到 cacheDir/library-index.json，启动/首次扫描时加载，写入走 tmp+rename 且节流。
const INDEX_VERSION = 1;
const INDEX_FILE = 'library-index.json';
const INDEX_WRITE_MIN_MS = 30000; // 索引变化后最多每 30s 落盘一次
const DEFAULT_INDEX_MAX_AGE_MS = 5 * 60 * 1000;

let dirCache = new Map(); // normPath(dir) -> { dir, mtimeMs, statAt, files: [{ name, size, mtimeMs, part }], stale? }
let dirWatchers = new Map(); // normPath(dir) -> fs.FSWatcher（目录内文件原地写入/改 mtime 时让缓存失效）
const dirWatchSeq = new Map(); // normPath(dir) -> 事件计数（扫描期间收到事件也不把结果当新鲜缓存）
let indexLoaded = false;
let indexLoading = null;
let indexDirty = false;
let indexLastWriteAt = 0;
let persistChain = Promise.resolve();
const scanMetrics = {
  dirsStat: 0,
  cacheHits: 0,
  cacheMisses: 0,
  fileStats: 0,
  totalFileStats: 0,
  totalCacheHits: 0,
  totalCacheMisses: 0,
  lastScanAt: 0,
  lastScanMs: 0,
  indexWrites: 0,
  indexLoadError: null
};

function indexMaxAgeMs() {
  const n = Number(cfg.get().indexMaxAgeMs);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_INDEX_MAX_AGE_MS;
}

function indexFilePath() {
  const c = cfg.get();
  return path.join(c.cacheDir || path.join(__dirname, '..', 'cache'), INDEX_FILE);
}

function normalizeIndexEntry(key, ent) {
  if (!key || !ent || typeof ent !== 'object' || Array.isArray(ent)) return null;
  const mtimeMs = Number(ent.mtimeMs);
  const statAt = Number(ent.statAt);
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(statAt)) return null;
  const files = [];
  if (Array.isArray(ent.files)) {
    for (const f of ent.files) {
      if (!f || typeof f.name !== 'string') continue;
      const size = Number(f.size);
      const fm = Number(f.mtimeMs);
      if (!Number.isFinite(size) || !Number.isFinite(fm)) continue;
      // 保留 sidecar 元数据（liveId/标题/封面等），避免控制台重启命中磁盘索引后丢失（影响封面预热复用/历史归并）
      const meta = f.meta && typeof f.meta === 'object' && !Array.isArray(f.meta) ? {
        liveId: f.meta.liveId == null ? null : String(f.meta.liveId),
        title: typeof f.meta.title === 'string' ? f.meta.title : '',
        owner: typeof f.meta.owner === 'string' ? f.meta.owner : '',
        platform: typeof f.meta.platform === 'string' ? f.meta.platform : '',
        liveStartMs: Number.isFinite(Number(f.meta.liveStartMs)) && Number(f.meta.liveStartMs) > 0 ? Number(f.meta.liveStartMs) : null,
        recordStartMs: Number.isFinite(Number(f.meta.recordStartMs)) && Number(f.meta.recordStartMs) > 0 ? Number(f.meta.recordStartMs) : null,
        recordEndMs: Number.isFinite(Number(f.meta.recordEndMs)) && Number(f.meta.recordEndMs) > 0 ? Number(f.meta.recordEndMs) : null,
        durationSec: Number.isFinite(Number(f.meta.durationSec)) && Number(f.meta.durationSec) > 0 ? Number(f.meta.durationSec) : null,
        status: typeof f.meta.status === 'string' ? f.meta.status : '',
        thumb: typeof f.meta.thumb === 'string' && f.meta.thumb ? f.meta.thumb : null
      } : null;
      files.push({ name: f.name, size, mtimeMs: fm, part: typeof f.part === 'string' ? f.part : null, meta });
    }
  }
  return { dir: typeof ent.dir === 'string' ? ent.dir : '', mtimeMs, statAt, files };
}

async function backupCorruptIndex(file, reason) {
  const backup = `${file}.corrupt-${Date.now()}-${process.pid}.bak`;
  try {
    await fs.promises.rename(file, backup);
    console.warn(`[recording-console] 录像库索引不可用（${reason}），已备份为 ${backup}`);
  } catch (e) {
    console.warn(`[recording-console] 录像库索引不可用（${reason}），备份失败（${e.message}），忽略并重建`);
    try {
      await fs.promises.unlink(file);
    } catch (e2) {
      /* 忽略：下次写入会覆盖 */
    }
  }
}

function loadIndexOnce() {
  if (indexLoaded) return Promise.resolve();
  if (indexLoading) return indexLoading;
  indexLoading = (async () => {
    try {
      const file = indexFilePath();
      let raw = null;
      try {
        raw = await fs.promises.readFile(file, 'utf8');
      } catch (e) {
        if (e.code !== 'ENOENT') {
          scanMetrics.indexLoadError = e.message;
          console.warn(`[recording-console] 读取录像库索引失败（${e.message}），忽略并重建`);
        }
        return;
      }
      let data = null;
      let bad = '';
      try {
        data = JSON.parse(raw);
      } catch (e) {
        bad = 'JSON 解析失败';
      }
      if (!bad) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) bad = '结构不合法';
        else if (data.version !== INDEX_VERSION) bad = `版本号 ${data.version} 不受支持`;
        else if (!data.dirs || typeof data.dirs !== 'object' || Array.isArray(data.dirs)) bad = '目录表不合法';
      }
      if (bad) {
        await backupCorruptIndex(file, bad);
        return;
      }
      for (const [key, ent] of Object.entries(data.dirs)) {
        const norm = normalizeIndexEntry(key, ent);
        if (norm) dirCache.set(key, norm);
      }
    } catch (e) {
      scanMetrics.indexLoadError = e.message;
      console.warn(`[recording-console] 加载录像库索引异常（${e.message}），忽略并重建`);
    } finally {
      indexLoaded = true;
      indexLoading = null;
    }
  })();
  return indexLoading;
}

function markIndexDirty() {
  indexDirty = true;
}

function persistIndex() {
  persistChain = persistChain
    .then(async () => {
      if (!indexDirty) return;
      const file = indexFilePath();
      const dirs = {};
      for (const [key, ent] of dirCache) {
        dirs[key] = { dir: ent.dir, mtimeMs: ent.mtimeMs, statAt: ent.statAt, files: ent.files };
      }
      const payload = JSON.stringify({ version: INDEX_VERSION, updatedAt: Date.now(), dirs });
      indexDirty = false;
      indexLastWriteAt = Date.now();
      let tmp = null;
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        await fs.promises.writeFile(tmp, payload, 'utf8');
        await fs.promises.rename(tmp, file);
        scanMetrics.indexWrites++;
      } catch (e) {
        indexDirty = true; // 下次扫描再试，不影响扫描结果
        console.warn(`[recording-console] 写录像库索引失败：${e.message}`);
        if (tmp) {
          try {
            await fs.promises.unlink(tmp);
          } catch (e2) {
            /* 忽略 */
          }
        }
      }
    })
    .catch(() => {});
  return persistChain;
}

async function maybePersistIndex(force = false) {
  if (!indexDirty) return;
  // 节流：索引变化后最多每 INDEX_WRITE_MIN_MS 写一次；首次写入（indexLastWriteAt=0）立即落盘
  if (!force && indexLastWriteAt && Date.now() - indexLastWriteAt < INDEX_WRITE_MIN_MS) return;
  await persistIndex();
}

function flushIndex() {
  return maybePersistIndex(true);
}

function sameFileEntries(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name || a[i].size !== b[i].size || a[i].mtimeMs !== b[i].mtimeMs) return false;
  }
  return true;
}

function watchEnabled() {
  const c = cfg.get();
  return c.indexWatch !== false;
}

function stopDirWatcher(key) {
  const watcher = dirWatchers.get(key);
  if (!watcher) return;
  dirWatchers.delete(key);
  try {
    watcher.close();
  } catch (e) {
    /* ignore */
  }
}

// 目录监听只负责“让缓存失效”：监视到目录内任何条目变动（含 Windows 上原地写文件/改 mtime，
// 这类操作不会更新目录自身 mtime），下次扫描就重新 readdir+stat。监听失败不影响扫描，靠 mtime+TTL 兜底。
function ensureDirWatcher(dir, key) {
  if (!watchEnabled() || dirWatchers.has(key)) return;
  try {
    const watcher = fs.watch(dir, { persistent: false }, () => {
      dirWatchSeq.set(key, (dirWatchSeq.get(key) || 0) + 1);
      const ent = dirCache.get(key);
      if (ent) ent.stale = true;
    });
    watcher.on('error', () => stopDirWatcher(key));
    dirWatchers.set(key, watcher);
  } catch (e) {
    /* 监听不可用（句柄耗尽/文件系统不支持）时忽略 */
  }
}

function hasStaleEntries() {
  for (const ent of dirCache.values()) {
    if (ent && ent.stale) return true;
  }
  return false;
}

function closeWatchers() {
  for (const key of [...dirWatchers.keys()]) stopDirWatcher(key);
}

function dirHasActiveFile(dir, activeList) {
  const prefix = normPath(dir) + '\\';
  for (const p of activeList) {
    if (p.startsWith(prefix)) return true;
  }
  return false;
}

// 取某个目录的视频文件元数据：目录 mtime 未变且没有活跃录制时直接复用缓存，
// 否则 readdir + 并发 stat 后更新缓存（仅元数据变化时标记索引脏，避免无谓写盘）。
async function readDirVideoEntries(dir, dirStat, activeList, now) {
  const key = normPath(dir);
  const cached = dirCache.get(key);
  const active = dirHasActiveFile(dir, activeList);
  const canReuse =
    !!cached && !cached.stale && cached.mtimeMs === dirStat.mtimeMs && !active && now - cached.statAt <= indexMaxAgeMs();
  if (canReuse) {
    scanMetrics.cacheHits++;
    scanMetrics.totalCacheHits++;
    return cached.files;
  }
  const seq0 = dirWatchSeq.get(key) || 0;
  scanMetrics.cacheMisses++;
  scanMetrics.totalCacheMisses++;
  const names = await listVideoFiles(dir);
  const stats = await statFilesConcurrent(names.map((name) => path.join(dir, name)));
  const sidecars = await readSidecarsConcurrent(dir, names);
  scanMetrics.fileStats += names.length;
  scanMetrics.totalFileStats += names.length;
  const files = [];
  for (let i = 0; i < names.length; i++) {
    const st = stats[i];
    if (!st) continue;
    const name = names[i];
    const ext = path.extname(name);
    const nameNoExt = name.slice(0, name.length - ext.length);
    files.push({
      name,
      size: st.size,
      mtimeMs: st.mtimeMs,
      part: /_PART\d{2,}$/i.test(nameNoExt) ? nameNoExt.slice(nameNoExt.length - 7) : null,
      meta: sidecars[i] || null
    });
  }
  if (!cached || cached.mtimeMs !== dirStat.mtimeMs || !sameFileEntries(cached.files, files)) markIndexDirty();
  // 扫描期间目录又变了（watcher 事件）：这次结果先标 stale，下一轮必定重扫，避免把旧数据当新鲜缓存
  const changedDuringScan = (dirWatchSeq.get(key) || 0) !== seq0;
  dirCache.set(key, { dir, mtimeMs: dirStat.mtimeMs, statAt: now, files, stale: changedDuringScan });
  return files;
}

function idleScanIntervalMs() {
  const n = Number(cfg.get().idleScanIntervalMs);
  return Number.isFinite(n) && n > 0 ? n : 60000;
}

// ---------------- 把同一场直播的碎片合成一场 ----------------
// 断流重连时录制引擎会另起一个文件（名字里的时间戳变了），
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
    const meta = g.files.map((f) => f.meta).find(Boolean) || null;
    const parsedStartMs = g.parsed.startMs || (meta && (meta.recordStartMs || meta.liveStartMs)) || newest;
    const startMs = Math.min(parsedStartMs, newest || parsedStartMs);
    parts.push({
      base,
      title: g.parsed.title || (meta && meta.title) || '',
      files: g.files,
      startMs,
      endMs: Math.max(startMs, newest),
      liveId: (meta && meta.liveId) || (liveIndex && liveIndex.get(historyKey(ownerDir, base))) || null,
      meta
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
        if (!cur.meta && p.meta) cur.meta = p.meta;
        if (!cur.liveId) cur.liveId = p.liveId;
        continue;
      }
    }
    cur = { title: p.title, startMs: p.startMs, endMs: p.endMs, liveId: p.liveId, parts: [p], meta: p.meta || null };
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
    title: cluster.title || (cluster.meta && cluster.meta.title) || first.base,
    meta: cluster.meta || null,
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
  const t0 = Date.now();
  const c = cfg.get();
  const now = Date.now();
  const sessions = [];
  const roots = [];
  await loadIndexOnce();

  scanMetrics.dirsStat = 0;
  scanMetrics.cacheHits = 0;
  scanMetrics.cacheMisses = 0;
  scanMetrics.fileStats = 0;

  const activeList = [...activeRecordPaths].map(normPath);
  const activeSet = new Set(activeList);
  const seenDirs = new Set();
  // 本次不可见的根目录名下旧缓存先保留（可能是移动硬盘临时离线，重新接上后 mtime 未变可继续复用）
  const missingRootPrefixes = [];

  for (const root of c.recordRoots) {
    const rootSt = await statOrNull(root);
    if (!rootSt || !rootSt.isDirectory()) {
      missingRootPrefixes.push(normPath(root) + '\\');
      continue;
    }
    roots.push(root);
    const platform = path.basename(root);
    for (const owner of await listDirs(root)) {
      const ownerDir = path.join(root, owner);
      if (normPath(ownerDir) === normPath(c.mergedDir)) continue;
      const dirKey = normPath(ownerDir);
      seenDirs.add(dirKey);
      const st = await statOrNull(ownerDir);
      if (!st || !st.isDirectory()) {
        if (dirCache.delete(dirKey)) markIndexDirty();
        continue;
      }
      scanMetrics.dirsStat++;
      const files = await readDirVideoEntries(ownerDir, st, activeList, now);
      if (!files.length) continue;
      const groups = new Map();
      for (const f of files) {
        const ext = path.extname(f.name);
        const nameNoExt = f.name.slice(0, f.name.length - ext.length);
        const parsed = parseSessionName(nameNoExt);
        const baseKey = parsed.base;
        if (!groups.has(baseKey)) groups.set(baseKey, { parsed, files: [] });
        groups.get(baseKey).files.push({
          name: f.name,
          path: path.join(ownerDir, f.name),
          size: f.size,
          mtimeMs: f.mtimeMs,
          part: f.part,
          meta: f.meta || null
        });
      }
      for (const cluster of clusterParts(groups, ownerDir, liveIndex)) {
        sessions.push(buildRecordSession(ownerDir, platform, owner, cluster, activeSet, now));
      }
    }
  }

  // 合并成品
  if (c.mergedDir) {
    const st = await statOrNull(c.mergedDir);
    if (st && st.isDirectory()) {
      roots.push(c.mergedDir);
      const mergedKey = normPath(c.mergedDir);
      seenDirs.add(mergedKey);
      scanMetrics.dirsStat++;
      const mergedFiles = await readDirVideoEntries(c.mergedDir, st, activeList, now);
      for (const f of mergedFiles) {
        const name = f.name;
        const ext = path.extname(name);
        const nameNoExt = name.slice(0, name.length - ext.length);
        const parsed = parseSessionName(nameNoExt);
        const full = path.join(c.mergedDir, name);
        sessions.push({
          id: sessionIdFor(c.mergedDir, parsed.base),
          kind: 'merged',
          platform: '合并成品',
          owner: '合并成品',
          title: parsed.title || parsed.base,
          base: parsed.base,
          dir: c.mergedDir,
          startMs: parsed.startMs || f.mtimeMs,
          files: [{ name, path: full, size: f.size, mtimeMs: f.mtimeMs, part: null }],
          totalSize: f.size,
          latestMtime: f.mtimeMs,
          recording: false,
          recordingFile: null,
          merged: true
        });
      }
    }
  }

  // 清理缓存里已消失的目录（被删除的 owner 目录/合并目录/不再配置的根目录）
  const mergedKeyNow = c.mergedDir ? normPath(c.mergedDir) : null;
  for (const key of [...dirCache.keys()]) {
    if (seenDirs.has(key)) continue;
    if (missingRootPrefixes.some((p) => key.startsWith(p))) continue;
    if (mergedKeyNow && key === mergedKeyNow) continue;
    dirCache.delete(key);
    markIndexDirty();
  }

  // 目录监听：给本次见到的目录挂上 watcher（数量=owner 目录数+合并目录，很少），已消失的关掉
  for (const key of [...dirWatchers.keys()]) {
    if (!seenDirs.has(key)) stopDirWatcher(key);
  }
  if (watchEnabled()) {
    for (const key of seenDirs) {
      const ent = dirCache.get(key);
      if (ent && ent.dir) ensureDirWatcher(ent.dir, key);
    }
  }

  sessions.sort((a, b) => (b.startMs || b.latestMtime) - (a.startMs || a.latestMtime));
  const byId = new Map(sessions.map((s) => [s.id, s]));
  scanMetrics.lastScanAt = Date.now();
  scanMetrics.lastScanMs = scanMetrics.lastScanAt - t0;
  await maybePersistIndex();
  return { sessions, byId, roots, hadActive: activeList.length > 0 };
}

let scanPending = null;
async function refresh(activeRecordPaths = new Set(), force = false, opts = {}) {
  const c = cfg.get();
  // 用 at 判断缓存是否新鲜，不能再用 sessions.length：空库时列表永远为 0，
  // 会让每个轮询请求都触发一次全量重扫。
  // opts.idle：后台循环在「没有活跃录制」时用更长的 idleScanIntervalMs 作为 TTL，
  // 静默期不再每 scanIntervalMs 扫一次库；请求路径 /api/videos 不传 opts，行为保持不变。
  const idleMode = !!(opts && opts.idle && !force);
  const ttl = idleMode ? Math.max(Number(c.scanIntervalMs) || 0, idleScanIntervalMs()) : c.scanIntervalMs;
  // 上一轮扫描时还有活跃录制、这一轮已停止：强制再扫一轮，及时把录制标记/收尾后的文件大小更新掉，
  // 之后进入真正的静默跳过。
  const leavingActive = idleMode && cache.hadActive;
  // 静默期 watcher 报告目录内有变动（例如文件原地写入/改 mtime）：不跳过这一轮，及时刷新
  const watchDirty = idleMode && hasStaleEntries();
  if (!force && cache.at && !leavingActive && !watchDirty && Date.now() - cache.at < ttl) return cache;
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
    const res = await engineClient.recordHistory(r.channelId, r.providerId, { page, pageSize: 200 });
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
  const res = await engineClient.recordHistory(r.channelId, r.providerId, { page: 1, pageSize: 1000, sinceRev });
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
  const meta = session.meta || null;
  const startMs = session.startMs || (h && (h.liveStartMs || h.recordStartMs)) || (meta && (meta.liveStartMs || meta.recordStartMs)) || session.latestMtime;
  const endMs = session.endMs || (h && h.recordEndMs) || (meta && meta.recordEndMs) || null;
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
      : meta && (meta.liveId || meta.title || meta.recordStartMs)
        ? {
            id: null,
            liveId: meta.liveId,
            title: meta.title || session.title,
            danmaNum: null,
            interactNum: null,
            recordStartMs: meta.recordStartMs,
            recordEndMs: meta.recordEndMs,
            source: 'meta'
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

function scanStats() {
  return {
    ...scanMetrics,
    indexedDirs: dirCache.size,
    watchedDirs: dirWatchers.size,
    staleEntries: [...dirCache.values()].filter((e) => e && e.stale).length,
    indexDirty,
    indexLoaded,
    indexPath: indexFilePath(),
    indexMaxAgeMs: indexMaxAgeMs(),
    idleScanIntervalMs: idleScanIntervalMs()
  };
}

// 「录完即合」候选：已结束、文件仍在、结束时间晚于 after 的录制场次（按 endMs 升序）。
// 依赖当前 cache.sessions（调用方先 refresh）；合并成品（kind=merged）与录制中的场次一律不返回。
function listMergeCandidates(opts = {}) {
  const rawAfter = Number(opts.after);
  const after = Number.isFinite(rawAfter) && rawAfter > 0 ? rawAfter : 0;
  const rawLimit = Number(opts.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 20;
  const out = [];
  for (const s of cache.sessions) {
    if (!s || s.kind !== 'record' || s.recording) continue;
    if (!Array.isArray(s.files) || s.files.length === 0) continue;
    if (!Number.isFinite(s.endMs) || s.endMs <= after) continue;
    const files = [];
    let allExist = true;
    for (const f of s.files) {
      if (!f || typeof f.path !== 'string' || !f.path) {
        allExist = false;
        break;
      }
      if (!fs.existsSync(f.path)) {
        allExist = false;
        break;
      }
      files.push({ name: f.name, path: f.path, size: f.size });
    }
    if (!allExist) continue;
    out.push({
      id: s.id,
      dir: s.dir,
      platform: s.platform,
      owner: s.owner,
      title: s.title,
      startMs: s.startMs,
      endMs: s.endMs,
      liveId: (s.meta && s.meta.liveId) || null,
      files,
      totalSize: s.totalSize
    });
  }
  out.sort((a, b) => a.endMs - b.endMs);
  return out.slice(0, limit);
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
  scanStats,
  flushIndex,
  closeWatchers,
  listMergeCandidates,
  get cache() {
    return cache;
  }
};
