// autoMerge.js - 录完即合（引擎侧）：App 关闭时由常驻录制引擎把已结束场次自动合并为 MP4。
// 纯函数 helper + ffmpeg 合并实现，不依赖 Electron；engine.js 负责调度/状态/心跳判断。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

/** 场次结束后默认等待时长（给录制器收尾/文件落盘留缓冲） */
export const DEFAULT_MERGE_DELAY_MS = 90_000;
/** 只处理最近 24h 内结束的场次（避免首次升级把历史旧场次全部自动合并） */
export const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 无 live_id 时相邻记录链式归并的最大时间间隔 */
export const NO_LIVE_GAP_MS = 30 * 60 * 1000;
/** 单场合并超时（30 分钟） */
export const DEFAULT_MERGE_TIMEOUT_MS = 30 * 60 * 1000;
/** App 心跳新鲜阈值：超过该时长未更新视为 App 已不在运行 */
export const HEARTBEAT_FRESH_MS = 90_000;

/** 清洗 Windows 非法字符、控制字符、末尾点/空格，并限制长度（与 src/shared/naming.ts 完全同规则） */
export function sanitizeFileNamePart(input, maxLen = 100) {
  const raw = typeof input === 'string' ? input : '';
  const cleaned = raw
    // eslint-disable-next-line no-control-regex -- 刻意匹配 Windows 文件名不允许的控制字符
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  const safe = cleaned || '未命名';
  return safe.length > maxLen ? safe.slice(0, maxLen) : safe;
}

/** 统一输出基础名（不含 .mp4）：标题_YYYY-MM-DD[_HHMMSS]（与 src/shared/naming.ts 完全同规则） */
export function genSessionBaseName(opts) {
  const o = opts || {};
  const title = sanitizeFileNamePart(o.title || '未命名', 100);
  const datePart = /^\d{4}-\d{2}-\d{2}$/.test(o.date || '')
    ? o.date
    : sanitizeFileNamePart(o.date || '未知日期', 20);
  const ts = o.startTimestamp;
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime())) {
      const pad = (n) => String(n).padStart(2, '0');
      return `${title}_${datePart}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    }
  }
  return `${title}_${datePart}`;
}

/** 本地日期 YYYY-MM-DD */
export function localDateStr(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 路径归一化 key（Windows 大小写不敏感） */
export function normalizePathKey(p) {
  let resolved;
  try {
    resolved = path.resolve(String(p || ''));
  } catch {
    resolved = String(p || '');
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 读取 App 存活心跳文件（userData/app-heartbeat.json）；不存在/损坏返回 null */
export function readAppHeartbeat(heartbeatPath) {
  if (!heartbeatPath) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(heartbeatPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

/**
 * App 是否仍在运行（心跳是否新鲜）：
 * - 文件不存在/损坏/stopped===true/ts 非法 → App 已不在运行（false）；
 * - now - ts > freshMs → 心跳过期（false）；否则新鲜（true）。
 */
export function isAppHeartbeatFresh(heartbeatPath, opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const freshMs = Number.isFinite(Number(opts.freshMs)) ? Number(opts.freshMs) : HEARTBEAT_FRESH_MS;
  const hb = readAppHeartbeat(heartbeatPath);
  if (!hb) return false;
  if (hb.stopped === true) return false;
  const ts = Number(hb.ts);
  if (!Number.isFinite(ts) || ts <= 0) return false;
  return now - ts <= freshMs;
}

function toKeySet(input, mapFn) {
  const out = new Set();
  if (!input) return out;
  const iter = input instanceof Set || Array.isArray(input) ? input : [];
  for (const item of iter) {
    if (item === null || item === undefined) continue;
    try {
      out.add(mapFn(item));
    } catch {
      /* 单个非法项忽略 */
    }
  }
  return out;
}

function firstText(list) {
  for (const v of list) {
    if (typeof v === 'string') {
      const t = v.trim();
      if (t) return t;
    }
  }
  return '';
}

function firstPositive(...vals) {
  for (const v of vals) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function recordLabel(rec) {
  return firstText([rec?.name, rec?.title]);
}

/**
 * 从 history 记录归并“已稳定”的已完成场次。
 *
 * @param {object[]} records history 记录数组
 * @param {object} [opts]
 * @param {number} [opts.now] 当前时间（默认 Date.now）
 * @param {Set<string>|string[]} [opts.activeRooms] 正在录制中的房间 key：`${platform}|${roomId}`
 * @param {(platform:string, roomId:string)=>boolean} [opts.isRoomActive] 正在录制中的房间回调
 * @param {Set<string>|string[]} [opts.activeFiles] 正在写入的录制文件路径
 * @param {number} [opts.delayMs] 场次最后结束时间距 now 至少多久才认为“已稳定”（默认 90s）
 * @param {number} [opts.windowMs] 只保留 endMs >= now - windowMs 的场次（默认 24h）
 * @param {(file:string)=>boolean} [opts.fileExists] 文件存在性判断（默认 fs）
 * @returns {Array<{key:string,platform:string,roomId:string,liveId:string,title:string,owner:string,startMs:number,endMs:number,files:string[]}>}
 */
export function groupCompletedSessions(records, opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const delayMs = Number.isFinite(Number(opts.delayMs)) ? Math.max(0, Number(opts.delayMs)) : DEFAULT_MERGE_DELAY_MS;
  const windowMs = Number.isFinite(Number(opts.windowMs)) ? Math.max(0, Number(opts.windowMs)) : DEFAULT_WINDOW_MS;
  const fileExists = typeof opts.fileExists === 'function'
    ? opts.fileExists
    : (p) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    };
  const activeRooms = toKeySet(opts.activeRooms, (k) => String(k));
  const activeFiles = toKeySet(opts.activeFiles, normalizePathKey);
  const isRoomActiveCb = typeof opts.isRoomActive === 'function' ? opts.isRoomActive : null;
  const isRoomActive = (platform, roomId) => {
    const key = `${String(platform ?? '')}|${String(roomId ?? '').trim()}`;
    if (activeRooms.has(key)) return true;
    if (isRoomActiveCb) {
      try {
        if (isRoomActiveCb(String(platform ?? ''), String(roomId ?? ''))) return true;
      } catch {
        /* 回调异常按不在录制处理 */
      }
    }
    return false;
  };

  // 1) 过滤出“文件已存在的 completed 记录”，按房间分桶
  const byRoom = new Map();
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || rec.status !== 'completed') continue;
    const file = typeof rec.video_file === 'string' ? rec.video_file.trim() : '';
    if (!file) continue;
    if (!fileExists(file)) continue;
    const platform = String(rec.platform ?? '');
    const roomId = String(rec.room_id ?? '').trim();
    const startMs = firstPositive(rec.live_start_time, rec.record_start_time);
    if (!(startMs > 0)) continue;
    const rawEnd = firstPositive(rec.record_end_time, rec.record_start_time);
    const endMs = Math.max(startMs, rawEnd);
    const liveId = rec.live_id === null || rec.live_id === undefined ? '' : String(rec.live_id).trim();
    const active = isRoomActive(platform, roomId) || activeFiles.has(normalizePathKey(file));
    const bucketKey = `${platform}|${roomId}`;
    let bucket = byRoom.get(bucketKey);
    if (!bucket) {
      bucket = [];
      byRoom.set(bucketKey, bucket);
    }
    bucket.push({ record: rec, file, platform, roomId, liveId, startMs, endMs, active });
  }

  const built = [];

  const buildSession = (list, platform, roomId, liveId) => {
    const sorted = [...list].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.file.localeCompare(b.file));
    const files = [];
    const seen = new Set();
    for (const it of sorted) {
      const nk = normalizePathKey(it.file);
      if (seen.has(nk)) continue;
      seen.add(nk);
      files.push(it.file);
    }
    let startMs = Infinity;
    let endMs = -Infinity;
    for (const it of sorted) {
      if (it.startMs < startMs) startMs = it.startMs;
      if (it.endMs > endMs) endMs = it.endMs;
    }
    const title = firstText(sorted.map((it) => it.record.title)) || firstText(sorted.map((it) => it.record.name)) || roomId || '未命名';
    const owner = firstText(sorted.map((it) => it.record.name)) || '';
    const active = sorted.some((it) => it.active) || isRoomActive(platform, roomId);
    const key = `${platform}|${roomId}|${liveId || 'nolive'}|${startMs}|${endMs}|${files.length}`;
    return {
      session: { key, platform, roomId, liveId: liveId || '', title, owner, startMs, endMs, files },
      active
    };
  };

  for (const bucket of byRoom.values()) {
    const { platform, roomId } = bucket[0];
    const liveGroups = new Map();
    const noLive = [];
    for (const item of bucket) {
      if (item.liveId) {
        let arr = liveGroups.get(item.liveId);
        if (!arr) {
          arr = [];
          liveGroups.set(item.liveId, arr);
        }
        arr.push(item);
      } else {
        noLive.push(item);
      }
    }
    // 同一 live_id 归为一场
    for (const [liveId, list] of liveGroups) {
      built.push(buildSession(list, platform, roomId, liveId));
    }
    // live_id 为空：按 name/owner（否则 title）相同分组，组内按时间排序后相邻记录间隔 ≤ 30 分钟链式归并
    const noLiveGroups = new Map();
    for (const item of noLive) {
      const label = recordLabel(item.record);
      let arr = noLiveGroups.get(label);
      if (!arr) {
        arr = [];
        noLiveGroups.set(label, arr);
      }
      arr.push(item);
    }
    for (const list of noLiveGroups.values()) {
      list.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.file.localeCompare(b.file));
      let chain = [];
      let chainEnd = -Infinity;
      const flush = () => {
        if (!chain.length) return;
        built.push(buildSession(chain, platform, roomId, ''));
        chain = [];
        chainEnd = -Infinity;
      };
      for (const item of list) {
        if (chain.length && item.startMs - chainEnd <= NO_LIVE_GAP_MS) {
          chain.push(item);
          if (item.endMs > chainEnd) chainEnd = item.endMs;
        } else {
          flush();
          chain = [item];
          chainEnd = item.endMs;
        }
      }
      flush();
    }
  }

  // 2) 只输出“已稳定”的场次：房间/文件不在录制中、结束已满 delayMs、且在 24h 窗口内
  const out = [];
  for (const { session, active } of built) {
    if (active) continue;
    if (now - session.endMs < delayMs) continue;
    if (session.endMs < now - windowMs) continue;
    out.push(session);
  }
  out.sort((a, b) => a.endMs - b.endMs || a.startMs - b.startMs || a.key.localeCompare(b.key));
  return out;
}

function cleanupQuiet(files) {
  for (const f of files) {
    if (!f) continue;
    try { fs.unlinkSync(f); } catch { /* 清理失败不影响返回 */ }
  }
}

/**
 * 用 ffmpeg concat demuxer（-c copy）把同一场次的多个录制文件合并为 MP4。
 * 不抛出异常：成功返回 { ok:true, size }，失败返回 { ok:false, error } 并清理临时文件。
 *
 * @param {string[]} filePaths 源文件（按播放顺序）
 * @param {string} outputPath 输出 MP4 路径
 * @param {object} opts
 * @param {string} opts.ffmpegPath ffmpeg 可执行文件
 * @param {string} [opts.tmpDir] 临时 list 文件目录（默认输出目录）
 * @param {number} [opts.timeoutMs] 超时（默认 30 分钟）
 * @param {(level:string,msg:string)=>void} [opts.log]
 */
export async function mergeSessionFiles(filePaths, outputPath, opts = {}) {
  const { ffmpegPath, timeoutMs = DEFAULT_MERGE_TIMEOUT_MS, log = () => {} } = opts || {};
  let listFile = '';
  let tmpOut = '';
  try {
    const files = (Array.isArray(filePaths) ? filePaths : [])
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => p.trim());
    if (!files.length) return { ok: false, error: '没有可合并的录制文件' };
    if (!outputPath || typeof outputPath !== 'string') return { ok: false, error: '缺少输出路径' };
    if (!ffmpegPath) return { ok: false, error: '未配置 ffmpeg' };
    for (const f of files) {
      let ok = false;
      try {
        ok = fs.statSync(f).isFile();
      } catch {
        ok = false;
      }
      if (!ok) return { ok: false, error: `源文件不存在：${f}` };
    }

    const outPath = path.resolve(outputPath);
    const outDir = path.dirname(outPath);
    fs.mkdirSync(outDir, { recursive: true });
    const tmpDir = opts.tmpDir ? path.resolve(opts.tmpDir) : outDir;
    fs.mkdirSync(tmpDir, { recursive: true });

    const uniq = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    listFile = path.join(tmpDir, `concat-${uniq}.txt`);
    const baseOut = /\.mp4$/i.test(outPath) ? outPath.slice(0, -4) : outPath;
    // 临时输出必须以 .mp4 结尾并使用 -f mp4，避免 ffmpeg 按扩展名推断失败
    tmpOut = `${baseOut}.tmp-${uniq}.mp4`;

    const lines = files.map((f) => {
      const abs = path.resolve(f);
      // Windows 下统一正斜杠，避免 concat demuxer 把反斜杠当转义
      const normalized = process.platform === 'win32' ? abs.replace(/\\/g, '/') : abs;
      // ffmpeg concat 语法：单引号内字面量，' 需写成 '\''
      return `file '${normalized.replace(/'/g, "'\\''")}'`;
    });
    fs.writeFileSync(listFile, lines.join('\n') + '\n', 'utf8');

    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', listFile,
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-c', 'copy',
      '-movflags', '+faststart',
      '-f', 'mp4',
      tmpOut
    ];

    const err = await new Promise((resolve) => {
      try {
        execFile(
          ffmpegPath,
          args,
          { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8' },
          (e, _stdout, stderr) => {
            if (!e) return resolve(null);
            const detail = String(stderr || '').trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(-2).join(' | ');
            if (e.killed) return resolve(`合并超时（${Math.round(Number(timeoutMs) / 1000)}s）${detail ? `：${detail}` : ''}`);
            resolve(detail || e.message || String(e));
          }
        );
      } catch (e) {
        resolve(e?.message || String(e));
      }
    });

    if (err) {
      cleanupQuiet([listFile, tmpOut]);
      log('warn', `合并命令失败：${err}`);
      return { ok: false, error: err };
    }

    let size = 0;
    try {
      size = fs.statSync(tmpOut).size;
    } catch {
      size = 0;
    }
    if (!(size > 0)) {
      cleanupQuiet([listFile, tmpOut]);
      return { ok: false, error: '合并输出为空文件' };
    }

    try {
      fs.renameSync(tmpOut, outPath);
    } catch (e) {
      cleanupQuiet([listFile, tmpOut]);
      return { ok: false, error: `写入合并输出失败：${e?.message || e}` };
    }
    cleanupQuiet([listFile]);
    return { ok: true, size };
  } catch (e) {
    cleanupQuiet([listFile, tmpOut]);
    const message = e?.message || String(e);
    try { log('warn', `合并异常：${message}`); } catch { /* ignore */ }
    return { ok: false, error: message };
  }
}
