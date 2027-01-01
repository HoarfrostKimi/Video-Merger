// 剔除代理环境变量，避免 ffmpeg 拉流误连未开启的本机代理（如 127.0.0.1:7897）
function cleanSpawnEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(http_proxy|https_proxy|all_proxy)$/i.test(k)) delete env[k];
  return env;
}
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const cfg = require('./config');
const { probeMedia } = require('./probe');
const { sha1, Lru, sleep } = require('./util');

const probeCache = new Lru(800);
const remuxJobs = new Map(); // sessionId -> {status, file, error, startedAt, progress}
const hlsSessions = new Map(); // key -> {key, dir, proc, lastAccess, kind, label, startedAt, error}
let remuxRunning = 0;
const remuxQueue = [];

// ---------------- 活跃录制感知（O-15） ----------------
// 录制（推流/落盘）是最高优先级；转封装、HLS 临时流、封面这些「可延后」的 ffmpeg 在录制期间主动让路：
// 转封装并发下调、HLS 空闲会话更快回收、HLS 新会话上限收紧；录制结束后自动恢复。
const ACTIVE_DEFAULT = 0;
let activeRecordings = ACTIVE_DEFAULT;

// 非负整数归一：负数 / NaN / 非数字 / undefined 一律按 0（没有活跃录制）处理
function normalizeActiveCount(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.floor(v);
}

// 转封装并发上限：active=0 用基础并发；录制活跃时每个录制让出 1 路，但始终保留至少 1 路
function computeRemuxLimit(base, active) {
  const b = Math.max(1, Math.floor(Number(base)) || 1);
  const a = normalizeActiveCount(active);
  if (a <= 0) return b;
  return Math.max(1, b - Math.min(a, b - 1));
}

// HLS 空闲回收阈值：录制活跃时减半（不低于 15 秒，且不超过基础值），让闲置的转流 ffmpeg 尽快退出
const HLS_IDLE_MIN_MS = 15000;
function computeHlsIdleTimeoutMs(baseMs, active) {
  const b = Number(baseMs);
  const base = Number.isFinite(b) && b > 0 ? b : 90000;
  const a = normalizeActiveCount(active);
  if (a <= 0) return base;
  return Math.min(base, Math.max(HLS_IDLE_MIN_MS, Math.round(base / 2)));
}

// HLS 会话上限：录制活跃时按活跃录制数收紧，但至少保留 2 路观看（基础值本身更小时不放大）
function computeHlsMaxSessions(base, active) {
  const b = Math.max(1, Math.floor(Number(base)) || 1);
  const a = normalizeActiveCount(active);
  if (a <= 0 || b <= 2) return b;
  return Math.min(b, Math.max(2, b - Math.min(a, Math.max(0, b - 2))));
}

// ---------------- 子进程注册表与低优先级 ----------------
// 子进程注册表：退出时统一清理，不留孤儿 ffmpeg 继续吃 CPU/带宽
const childProcs = new Set();
// 低于正常的进程优先级：Windows 用系统常量，POSIX 用 nice 值 5（+5 表示让出 CPU）
const LOW_PRIORITY_APPLIED = process.platform === 'win32' ? os.constants.priority.PRIORITY_BELOW_NORMAL : 5;
function applyLowPriority(proc) {
  try {
    if (!proc || !proc.pid) return false;
    os.setPriority(proc.pid, LOW_PRIORITY_APPLIED);
    return true;
  } catch (e) {
    // 无权限/进程已退出/平台不支持：静默忽略，不影响转封装与推流功能
    return false;
  }
}
function trackProc(proc) {
  applyLowPriority(proc);
  childProcs.add(proc);
  proc.once('close', () => childProcs.delete(proc));
  return proc;
}
function shutdownAll() {
  for (const key of [...hlsSessions.keys()]) {
    try {
      stopHls(key);
    } catch (e) {
      /* ignore */
    }
  }
  for (const proc of childProcs) {
    try {
      proc.kill();
    } catch (e) {
      /* ignore */
    }
  }
  childProcs.clear();
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// 有并发上限的任务队列：手机一屏滚过去会同时要十几张封面，
// 以前是每张直接 spawn 一个 ffmpeg，CPU 直接被抢干，推流也跟着卡。
const LIMITED_CONCURRENCY = 2;
const limitedQueue = [];
let limitedRunning = 0;
function runLimited(fn) {
  return new Promise((resolve, reject) => {
    limitedQueue.push({ fn, resolve, reject });
    pumpLimitedQueue();
  });
}
function pumpLimitedQueue() {
  while (limitedRunning < LIMITED_CONCURRENCY && limitedQueue.length) {
    const job = limitedQueue.shift();
    limitedRunning++;
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        limitedRunning--;
        pumpLimitedQueue();
      });
  }
}

// 小工具：带上限的并发 map（转封装前探测分段用）
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function mp4Dir() {
  return ensureDir(path.join(cfg.get().cacheDir, 'mp4'));
}
function hlsDir() {
  return ensureDir(path.join(cfg.get().cacheDir, 'hls'));
}
function thumbDir() {
  return ensureDir(path.join(cfg.get().cacheDir, 'thumbs'));
}

// ---------------- 探测 ----------------
// 有 ffprobe 用 ffprobe，没有（打包环境只带 ffmpeg）或 ffprobe 失败时回退 ffmpeg -i，逻辑统一在 src/probe.js
async function probe(target, { isUrl = false } = {}) {
  // URL key 用完整哈希，避免前缀相同但后面不同的流地址互相串缓存
  const key = isUrl ? `url:${sha1(target)}` : `file:${target}:${await statSig(target)}`;
  const cached = probeCache.get(key);
  if (cached) return cached;
  const r = await probeMedia(target, {
    isUrl,
    ffprobePath: cfg.ffprobePath(),
    ffmpegPath: cfg.ffmpegPath()
  });
  // URL 探测失败可能是瞬时断流，不长期缓存失败结果；文件 key 自带 size/mtime，可安全缓存
  if (r.ok || !isUrl) probeCache.set(key, r);
  return r;
}

async function statSig(file) {
  try {
    const st = await fs.promises.stat(file);
    return `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch (e) {
    return 'missing';
  }
}

// ---------------- 转封装（FLV → MP4，-c copy） ----------------
function sessionSignature(session) {
  return sha1(session.files.map((f) => `${f.name}:${f.size}:${Math.round(f.mtimeMs)}`).join('|'));
}

function mp4Paths(session) {
  const dir = mp4Dir();
  return {
    // out 只作为「老版本缓存」的兼容路径；真正对外提供的是 meta.file 指向的版本文件
    out: path.join(dir, `${session.id}.mp4`),
    meta: path.join(dir, `${session.id}.json`),
    tmp: path.join(dir, `${session.id}.part.mp4`)
  };
}

async function mp4State(session) {
  const p = mp4Paths(session);
  try {
    const meta = JSON.parse(await fs.promises.readFile(p.meta, 'utf8'));
    if (meta.sig !== sessionSignature(session)) return { ready: false, stale: true };
    const file = meta.file ? path.join(mp4Dir(), meta.file) : p.out;
    let st;
    try {
      st = await fs.promises.stat(file);
    } catch (e) {
      return { ready: false, stale: true };
    }
    if (st.size !== meta.size) return { ready: false, stale: true };
    return { ready: true, stale: false, file, size: st.size, meta };
  } catch (e) {
    return { ready: false, stale: true };
  }
}

// 转封装失败后先冷静一段时间，不要一失败就被下一次轮询立刻顶起来重转。
// 之前出过一次事故：旧成品被别的进程占着，rename 过来必失败，
// 前端每次轮询（1.5 秒）触发一次新的 ffmpeg，一场 2.4GB 的直播被反复重转，
// 前端还因为「新任务马上又是 running」永远看不到错误，只能无限转圈。
const REMUX_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const remuxFailures = new Map(); // sessionId -> { sig, at, error }

function enqueueRemux(session, { force = false } = {}) {
  const id = session.id;
  const existing = remuxJobs.get(id);
  if (existing && (existing.status === 'running' || existing.status === 'queued')) return existing;
  const sig = sessionSignature(session);
  if (!force) {
    const fail = remuxFailures.get(id);
    if (fail && fail.sig === sig && Date.now() - fail.at < REMUX_RETRY_COOLDOWN_MS) {
      return {
        status: 'error',
        sessionId: id,
        startedAt: fail.at,
        error: fail.error,
        canRetry: true,
        retryAfterMs: Math.max(0, fail.at + REMUX_RETRY_COOLDOWN_MS - Date.now())
      };
    }
  }
  remuxFailures.delete(id);
  const job = { status: 'queued', sessionId: id, startedAt: Date.now(), error: null, file: null };
  remuxJobs.set(id, job);
  remuxQueue.push(session);
  pumpRemuxQueue();
  return job;
}

// 手动重试：清掉失败记录，强制排一次队
function retryRemux(session) {
  const old = remuxJobs.get(session.id);
  if (old && (old.status === 'running' || old.status === 'queued')) return old;
  remuxFailures.delete(session.id);
  remuxJobs.delete(session.id);
  return enqueueRemux(session, { force: true });
}

function pumpRemuxQueue() {
  const limit = computeRemuxLimit(cfg.get().remuxConcurrency || 2, activeRecordings);
  while (remuxRunning < limit && remuxQueue.length) {
    const session = remuxQueue.shift();
    remuxRunning++;
    runRemux(session)
      .catch(() => {})
      .finally(() => {
        remuxRunning--;
        pumpRemuxQueue();
      });
  }
}

// 由后台轮询（server.js refreshAll）同步当前活跃录制数；只在变化时记一行日志并立即重新调度转封装队列，
// 这样录制刚开始（并发下调）或刚结束（额度恢复）都能马上生效。
function setActiveRecordingCount(n, force = false) {
  const next = normalizeActiveCount(n);
  if (next === activeRecordings) {
    if (force) pumpRemuxQueue();
    return activeRecordings;
  }
  const prev = activeRecordings;
  activeRecordings = next;
  try {
    const baseRemux = cfg.get().remuxConcurrency || 2;
    const baseHls = (cfg.get().hls && cfg.get().hls.maxSessions) || 4;
    console.log(`[recording-console] 活跃录制 ${prev} -> ${next}：转封装并发上限 ${computeRemuxLimit(baseRemux, next)}，HLS 会话上限 ${computeHlsMaxSessions(baseHls, next)}`);
  } catch (e) {
    /* 日志失败不影响调度 */
  }
  pumpRemuxQueue();
  return activeRecordings;
}

function getActiveRecordingCount() {
  return activeRecordings;
}

// ffmpeg 的报错以前只丢在内存里，出问题完全没法复盘；这里落到 logs/remux.log
function remuxLog(session, line) {
  try {
    const dir = ensureDir(path.join(cfg.get().cacheDir, 'logs'));
    fs.appendFileSync(path.join(dir, 'remux.log'), `${new Date().toISOString()} [${session.id}] ${line}\n`, 'utf8');
  } catch (e) {
    /* ignore */
  }
}

// 转封装看门狗：以前 ffmpeg 被杀或卡住时 job 会一直停在 running，前端只能无限转圈。
// 这里同时看「总时长」「文件长时间不增长」「30 秒还没产出文件」三种情况。
const REMUX_MAX_MS = 30 * 60 * 1000;
const REMUX_STALL_MS = 90 * 1000;

// 注意：App 自带的 @ffmpeg-installer 是较老的构建，不支持 -stats_period（会直接报 Unrecognized option），
// 进度刷新使用 -progress pipe:1 的默认节拍（约 0.5s/次）即可，不再传 -stats_period。
function runFfmpegWithWatchdog(session, tmp, args, progressCtx) {
  return new Promise((resolve) => {
    let done = false;
    let stderr = '';
    let lastSize = -1;
    let lastGrow = Date.now();
    const startedAt = Date.now();
    let timer = null;
    const finish = (err) => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      resolve(err);
    };
    const proc = trackProc(spawn(cfg.ffmpegPath(), args, { windowsHide: true, env: cleanSpawnEnv() }));
    // -progress pipe:1 时 ffmpeg 每 ~0.5s 往 stdout 写 key=value 进度。
    // 必须消费 stdout：不读的话管道缓冲写满，ffmpeg 会直接卡死在写进度上。
    let progBuf = '';
    let pendingOut = null;
    let pendingSpeed = null;
    let lastProgAt = 0;
    proc.stdout.on('data', (d) => {
      progBuf += d.toString();
      if (progBuf.length > 16000) progBuf = progBuf.slice(-8000);
      let idx;
      while ((idx = progBuf.indexOf('\n')) >= 0) {
        const line = progBuf.slice(0, idx).trim();
        progBuf = progBuf.slice(idx + 1);
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        const k = line.slice(0, eq);
        const v = line.slice(eq + 1);
        // out_time_us / out_time_ms 都是微秒（ffmpeg 的历史命名坑）
        if (k === 'out_time_us' || k === 'out_time_ms') {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 0) pendingOut = n / 1e6;
        } else if (k === 'speed') {
          const n = parseFloat(v); // '3.2x' 或 'N/A'
          pendingSpeed = Number.isFinite(n) && n > 0 ? n : null;
        } else if (k === 'progress' && progressCtx && progressCtx.job && pendingOut != null) {
          const now = Date.now();
          if (now - lastProgAt < 500 && v !== 'end') continue; // 节流：最多 2 次/秒
          lastProgAt = now;
          const total = progressCtx.totalSec;
          const doneSec = (progressCtx.baseSec || 0) + pendingOut;
          const percent = total ? Math.min(100, Math.round((doneSec / total) * 1000) / 10) : null;
          const etaSec = total && pendingSpeed ? Math.max(0, Math.round((total - doneSec) / pendingSpeed)) : null;
          progressCtx.job.progress = {
            percent,
            outSec: Math.round(doneSec * 10) / 10,
            totalSec: total ? Math.round(total) : null,
            speed: pendingSpeed,
            etaSec,
            at: now
          };
        }
      }
    });
    proc.stdout.on('error', () => {});
    const killWith = (why) => {
      try {
        proc.kill();
      } catch (e) {
        /* ignore */
      }
      finish(why);
    };
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    proc.on('error', (e) => finish(e.message));
    proc.on('close', (code) => finish(code === 0 ? null : stderr.trim().split('\n').slice(-3).join(' | ') || `ffmpeg 退出码 ${code}`));
    timer = setInterval(() => {
      if (done) return;
      let size = -1;
      try {
        size = fs.statSync(tmp).size;
      } catch (e) {
        size = -1;
      }
      if (size > lastSize) {
        lastSize = size;
        lastGrow = Date.now();
      }
      if (size < 0 && Date.now() - startedAt > 30 * 1000) return killWith('ffmpeg 30 秒还没有产出文件，已中止');
      if (Date.now() - lastGrow > REMUX_STALL_MS) return killWith(`ffmpeg ${Math.round(REMUX_STALL_MS / 1000)} 秒没有写入新数据，已中止`);
      if (Date.now() - startedAt > REMUX_MAX_MS) return killWith('转封装超过 30 分钟，已中止');
    }, 5000);
    timer.unref?.();
  });
}

// 清掉这一场次的旧成品（文件名带时间戳，逐个清；删不掉的（被占用/权限异常）就留着）
// 10 分钟内生成的跳过：手机上可能正播着这一版（录制中场次每次点播放都会重转），
// 立刻删会让正在播的请求扑空；过期的交给 LRU 清理。
function pruneOldVersions(session, keepName) {
  const dir = mp4Dir();
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(`${session.id}`) || !name.endsWith('.mp4') || name === keepName) continue;
    const isVersioned = /^[a-f0-9]{16}-[a-z0-9]+\.mp4$/.test(name);
    const isLegacy = name === `${session.id}.mp4`;
    if (!isVersioned && !isLegacy) continue;
    const full = path.join(dir, name);
    // 最近还有人按版本 URL 取过这一版（播放器的 Range 请求是断断续续的）：不能删
    if (recentlyServed(full)) continue;
    try {
      const st = fs.statSync(full);
      if (Date.now() - st.mtimeMs < 10 * 60 * 1000) continue;
    } catch (e) {
      /* stat 不到就当垃圾清 */
    }
    try {
      fs.unlinkSync(full);
    } catch (e) {
      /* 删不掉就留着，不影响这次的结果 */
    }
  }
}

// 版本锁定播放：/media/mp4/:id?v=<成品文件名> 取的是「点播放那一刻」的成品，
// 录制中场次再次重转不会把正在播的播放器脚下文件换掉（换掉就是 Range 偏移错乱→卡死→手机弹播放失败）。
function mp4VersionPath(name) {
  if (!/^[A-Za-z0-9_-]+\.mp4$/.test(String(name || ''))) return null;
  const f = path.join(mp4Dir(), name);
  return fs.existsSync(f) ? f : null;
}

// 每个成品文件最近一次被取用的时间：播放期间 Range 请求间隔可能几秒到几十秒，
// 只看「当前有没有开着的流」会漏，用滑动窗口兜住整段播放。
const servedAt = new Map();
function recentlyServed(file) {
  const t = servedAt.get(file);
  return t != null && Date.now() - t < 10 * 60 * 1000;
}

async function runRemux(session) {
  const job = remuxJobs.get(session.id) || { status: 'queued', sessionId: session.id };
  job.status = 'running';
  job.startedAt = Date.now();
  job.error = null;
  job.canRetry = false;
  remuxJobs.set(session.id, job);

  const sig = sessionSignature(session);
  const p = mp4Paths(session);
  let tmp = null;
  const normParts = [];
  try {
    remuxLog(session, `开始：${session.files.length} 个文件，共 ${Math.round((session.totalSize || 0) / 1024 / 1024)} MB`);

    // 只保留含视频流的分段（纯音频残片会让 concat 输出丢视频流）
    // 并发探测上限 4：以前是串行 ffprobe，一场 50 段要挨个跑完才开始转，点播放等得久
    const infos = await mapLimit(session.files, 4, (f) => probe(f.path));
    const usable = session.files.filter((f, i) => infos[i].hasVideo);
    if (!usable.length) throw new Error('这个场次里没有找到带视频流的文件');
    // 总时长 = 各可用分段时长之和（probe 顺带就有，不额外花钱）。拿不到就不给百分比，只给已处理秒数
    let totalSec = 0;
    let haveAllDur = true;
    session.files.forEach((f, i) => {
      if (!infos[i].hasVideo) return;
      if (infos[i].duration > 0) totalSec += infos[i].duration;
      else haveAllDur = false;
    });
    const totalDurationSec = haveAllDur && totalSec > 0 ? totalSec : null;
    job.progress = null;

    // 混合容器（flv 毫秒时间基 / ts 90kHz 时间基）直接 concat 流拷贝会把视频 PTS 换算飞：
    // 成品 moov 时长变成几百小时，手机播放卡死/黑屏/没法拖（真实事故：4:40 的场次变成 234 小时）。
    // 先把每段归一化成统一 timescale 的 MP4 再 concat，时间基一致时间轴才正确。
    const exts = new Set(usable.map((f) => path.extname(f.path).toLowerCase()));
    const needNormalize = exts.has('.ts') || exts.size > 1;
    let concatInputs = usable;
    if (needNormalize) {
      let baseSec = 0;
      for (let i = 0; i < usable.length; i++) {
        const part = path.join(mp4Dir(), `${session.id}.n${i}.${Date.now().toString(36)}.mp4`);
        const normArgs = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y',
          '-i', usable[i].path, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
          '-bsf:a', 'aac_adtstoasc', '-video_track_timescale', '90000', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', part];
        const nerr = await runFfmpegWithWatchdog(session, part, normArgs, { job, totalSec: totalDurationSec, baseSec });
        if (nerr) throw new Error(`分段归一化失败（${usable[i].name}）：${nerr}`);
        normParts.push(part);
        baseSec += infos[session.files.indexOf(usable[i])].duration || 0;
      }
      concatInputs = normParts.map((pp, i) => ({ path: pp, name: usable[i].name }));
      remuxLog(session, `混合格式 ${normParts.length} 段归一化完成，开始拼接`);
    }

    const listFile = path.join(mp4Dir(), `${session.id}.txt`);
    const listBody = concatInputs.map((f) => `file '${f.path.replace(/'/g, "'\\''")}'`).join('\n');
    fs.writeFileSync(listFile, listBody, 'utf8');
    // 每次都用独立的临时文件名：上次的半成品万一被别的进程占着删不掉，也不会挡住这一次
    tmp = path.join(mp4Dir(), `${session.id}.${Date.now().toString(36)}.part.mp4`);

    const base = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy'];
    // 归一化后的分段音频已是 ASC，不需要 adtstoasc；纯 flv 场次保留原来的两轮尝试
    const tryArgs = needNormalize
      ? [[...base, '-movflags', '+faststart', tmp]]
      : [
        [...base, '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', tmp],
        [...base, '-movflags', '+faststart', tmp]
      ];
    let lastErr = null;
    for (let i = 0; i < tryArgs.length; i++) {
      lastErr = await runFfmpegWithWatchdog(session, tmp, tryArgs[i], { job, totalSec: totalDurationSec });
      remuxLog(session, `第 ${i + 1} 次尝试：${lastErr ? '失败 - ' + lastErr : '成功'}`);
      if (!lastErr) break;
    }
    if (lastErr) throw new Error(lastErr);

    const st = fs.statSync(tmp);
    if (st.size < 1024) throw new Error('转封装结果异常（文件过小）');
    // 不再往固定的 <id>.mp4 上覆盖：Windows 上只要那个旧成品还被任何进程读着/挂着，
    // rename 过来就是 EPERM，然后每次轮询都白转了一遍 2.4GB（这次的卡死就是这么来的）。
    // 改成「每次产出都写新文件名 + meta 指向它」，旧的自然可以被清掉。
    const finalName = `${session.id}-${Date.now().toString(36)}.mp4`;
    const finalPath = path.join(mp4Dir(), finalName);
    fs.renameSync(tmp, finalPath);
    fs.writeFileSync(p.meta, JSON.stringify({ sig, size: st.size, at: Date.now(), file: finalName, files: usable.map((f) => f.name) }), 'utf8');
    pruneOldVersions(session, finalName);
    remuxFailures.delete(session.id);
    job.status = 'done';
    job.file = finalPath;
    job.finishedAt = Date.now();
    remuxLog(session, `完成：${Math.round(st.size / 1024 / 1024)} MB -> ${finalName}，用时 ${Math.round((Date.now() - job.startedAt) / 1000)} 秒`);
    return job;
  } catch (e) {
    job.status = 'error';
    job.error = e.message;
    job.canRetry = true;
    remuxFailures.set(session.id, { sig, at: Date.now(), error: e.message });
    remuxLog(session, `失败：${e.message}`);
    try {
      if (tmp) fs.unlinkSync(tmp);
    } catch (e2) {
      /* 半成品删不掉就算了，下次会用新名字，不会互相挡路 */
    }
    return job;
  } finally {
    try {
      fs.unlinkSync(path.join(mp4Dir(), `${session.id}.txt`));
    } catch (e) {
      /* ignore */
    }
    // 归一化中间产物用完就清（成功/失败都清），不占缓存盘
    for (const part of normParts) {
      try {
        fs.unlinkSync(part);
      } catch (e) {
        /* 删不掉就留着，不影响结果 */
      }
    }
  }
}

function remuxJob(sessionId) {
  return remuxJobs.get(sessionId) || null;
}

// ---------------- MP4 缓存容量治理 ----------------
// 容量统计覆盖 cache/mp4 下所有最终成品（含 meta 当前指向的版本）：
// 以前把「当前版本」放进 inUse 直接跳过，mp4MaxBytes 只约束旧版本，
// 最新成品无限累积（现网曾到 66GB）。现在超限时按 LRU 淘汰，
// 允许把当前版本连同对应 meta 一起删掉，下次播放会自动重新转封装。
// 保护：10 分钟内生成的、最近被播放器取用的、正在转封装/排队中的场次文件都不删。
let cleaning = null; // 进行中的清理任务；并发调用复用同一结果，避免返回不准的 0
const MP4_GRACE_MS = 10 * 60 * 1000;
const MP4_HALF_TTL_MS = 60 * 60 * 1000;
// 混合容器归一化的中间产物：<id>.n<序号>.<时间戳>.mp4，不是最终成品
const NORM_TEMP_RE = /^[a-f0-9]{16}\.n\d+\.[a-z0-9]+\.mp4$/i;

// 正在转封装/排队中的场次：这些场次的所有缓存文件本轮都不能删
function activeRemuxSessionIds() {
  const ids = new Set();
  for (const [id, job] of remuxJobs) {
    if (job && (job.status === 'running' || job.status === 'queued')) ids.add(id);
  }
  return ids;
}

// 按文件名判断是否属于活跃场次：<id>.mp4 / <id>-<ts>.mp4 / <id>.*.part.mp4 / <id>.txt / <id>.n*.mp4
function belongsToActiveRemux(name, ids) {
  for (const id of ids) {
    if (name === `${id}.mp4` || name.startsWith(`${id}.`) || name.startsWith(`${id}-`)) return true;
  }
  return false;
}

// 任务表收口：完成/失败超过 1 小时的条目清掉，失败冷却过期的记录也清掉
function pruneRemuxState() {
  const now = Date.now();
  for (const [k, t] of servedAt) if (now - t > 60 * 60 * 1000) servedAt.delete(k);
  for (const [id, j] of remuxJobs) {
    if ((j.status === 'done' || j.status === 'error') && now - (j.finishedAt || j.startedAt || 0) > 60 * 60 * 1000) {
      remuxJobs.delete(id);
    }
  }
  for (const [id, f] of remuxFailures) {
    if (now - f.at > REMUX_RETRY_COOLDOWN_MS) remuxFailures.delete(id);
  }
}
async function cleanupMp4Cache() {
  if (cleaning) return cleaning;
  cleaning = (async () => {
    const removed = [];
    let keptBytes = 0;
    try {
      pruneRemuxState();
      const maxBytes = Number((cfg.get().cache && cfg.get().cache.mp4MaxBytes) || 0);
      const dir = mp4Dir();
      const now = Date.now();
      let names = [];
      try {
        names = await fs.promises.readdir(dir);
      } catch (e) {
        return { removed: 0, keptBytes: 0 };
      }
      // 先读 meta：记录「哪些 meta 明确指向哪个成品」，删当前版本时才能准确带走它；
      // 旧版本被删时只要没有 meta 指向它，就绝不动 <sessionId>.json（它可能指向新版本）。
      const metas = new Map(); // meta 文件名 -> 解析结果（失败为 null）
      const metaOwners = new Map(); // 成品文件名 -> 指向它的 meta 文件名集合
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        let meta = null;
        try {
          meta = JSON.parse(await fs.promises.readFile(path.join(dir, name), 'utf8'));
        } catch (e) {
          meta = null;
        }
        metas.set(name, meta);
        if (meta && typeof meta === 'object' && typeof meta.file === 'string' && meta.file) {
          if (!metaOwners.has(meta.file)) metaOwners.set(meta.file, new Set());
          metaOwners.get(meta.file).add(name);
        }
      }

      // 半成品/列表文件沿用「超过一小时就清」；正在转封装/排队中的场次文件不碰
      for (const name of names) {
        const isHalf = name.endsWith('.part.mp4') || name.endsWith('.txt') || NORM_TEMP_RE.test(name);
        if (!isHalf) continue;
        if (belongsToActiveRemux(name, activeRemuxSessionIds())) continue;
        try {
          const full = path.join(dir, name);
          const st = await fs.promises.stat(full);
          if (now - st.mtimeMs > MP4_HALF_TTL_MS) await fs.promises.unlink(full);
        } catch (e) {
          /* ignore */
        }
      }

      // 容量统计：所有最终 .mp4（包括 meta 当前指向的版本、受保护的文件也要计入总量，
      // 只是淘汰时跳过它们，否则保护文件会让缓存看起来没超限）；半成品和归一化中间产物不计
      const entries = [];
      for (const name of names) {
        if (!name.endsWith('.mp4')) continue;
        if (name.endsWith('.part.mp4') || NORM_TEMP_RE.test(name)) continue;
        try {
          const full = path.join(dir, name);
          const st = await fs.promises.stat(full);
          if (!st.isFile()) continue;
          entries.push({
            name,
            full,
            size: st.size,
            mtimeMs: st.mtimeMs,
            // LRU 依据：生成时间与最近一次被取用（sendFile）时间取较新者
            lastUsedMs: Math.max(st.mtimeMs, servedAt.get(full) || 0)
          });
        } catch (e) {
          /* ignore */
        }
      }
      const total = entries.reduce((s, e) => s + e.size, 0);
      keptBytes = total;
      if (!maxBytes || total <= maxBytes) return { removed: 0, keptBytes };
      let excess = total - maxBytes;
      entries.sort((a, b) => a.lastUsedMs - b.lastUsedMs || a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
      for (const e of entries) {
        if (excess <= 0) break;
        if (now - e.mtimeMs < MP4_GRACE_MS) continue; // 10 分钟内生成的不删，可能正在看
        if (recentlyServed(e.full)) continue; // 最近还在被播放器取用的不删
        // 清理期间可能刚有场次开始重转，删前再确认一次
        if (belongsToActiveRemux(e.name, activeRemuxSessionIds())) continue;
        try {
          await fs.promises.unlink(e.full);
        } catch (err) {
          continue; // 文件被占用/无权限，跳过
        }
        // 文件删成功后，清掉确实指向它的 meta；legacy meta（无 file 字段）只在文件名就是 <sessionId>.mp4 时清
        const metaToDelete = new Set(metaOwners.get(e.name) || []);
        const legacyMeta = e.name.replace(/\.mp4$/, '.json');
        if (legacyMeta !== e.name && metas.has(legacyMeta)) {
          const m = metas.get(legacyMeta);
          if (m && typeof m === 'object' && !m.file) metaToDelete.add(legacyMeta);
        }
        for (const metaName of metaToDelete) {
          try {
            await fs.promises.unlink(path.join(dir, metaName));
            metas.delete(metaName);
          } catch (e2) {
            /* meta 删不掉不影响文件已释放；下次清理/重转会覆盖它 */
          }
        }
        servedAt.delete(e.full);
        excess -= e.size;
        keptBytes -= e.size;
        removed.push(e.name);
      }
      if (removed.length) console.log(`[recording-console] mp4 缓存清理 ${removed.length} 个文件，释放约 ${Math.round((total - keptBytes) / 1024 / 1024)} MB`);
    } catch (e) {
      /* ignore */
    }
    return { removed: removed.length, keptBytes };
  })().finally(() => {
    cleaning = null;
  });
  return cleaning;
}

setTimeout(() => cleanupMp4Cache(), 60 * 1000).unref?.();
setInterval(() => cleanupMp4Cache(), 60 * 60 * 1000).unref?.();

// 播放列表停更自愈：见过 ffmpeg 活着、分片一直在写，但 index.m3u8 卡在初版
// （Windows 上「写 tmp 再替换 rename」被旧目标文件顶住，替换失败就永远停更），
// 客户端拿着过期分片号全程 404 → 手机卡死报「播放失败」。
// 占住旧文件的进程查不到也不重要了：发现停更就把旧列表挪走，ffmpeg 下一次写入会重建它。
function healStalePlaylists() {
  const now = Date.now();
  for (const s of hlsSessions.values()) {
    if (s.stopped || s.healing) continue;
    const pl = path.join(s.dir, 'index.m3u8');
    // ffmpeg 已退出（老版本 ffmpeg 遇到 index.m3u8 被占用/变成目录时会直接退出）：
    // 只有「跟录」值得重新拉起（源文件还在增长）；限制连续尝试次数并检查源文件是否还新鲜，避免源结束后空转。
    if (s.alive === false) {
      if (s.kind !== 'follow') continue;
      const attempts = s.healAttempts || 0;
      if (attempts >= 5) continue;
      if (s.lastHealAt && now - s.lastHealAt < 15000) continue;
      if (s.tailFile) {
        try {
          const srcSt = fs.statSync(s.tailFile);
          if (now - srcSt.mtimeMs > 120000) continue;
        } catch (e) {
          continue;
        }
      }
      s.healing = true;
      s.healAttempts = attempts + 1;
      s.lastHealAt = now;
      // 停更/顶住的目标可能是目录（Windows 上 rename 替换目录必失败），递归清掉再重启
      try {
        fs.rmSync(pl, { recursive: true, force: true });
      } catch (e) {
        /* 删不动就靠 startHls 清目录兜底 */
      }
      console.log(`[recording-console] ${s.key} 转流进程已退出（${s.exitCode ?? 'error'}），重新拉起这一路跟录`);
      const params = s.restart;
      stopHls(s.key);
      startHls(s.key, params).catch(() => {}).finally(() => {
        s.healing = false;
      });
      continue;
    }
    if (now - s.startedAt < 20000) continue;
    try {
      const st = fs.statSync(pl);
      if (now - st.mtimeMs < 20000) continue;
      s.healing = true;
      // 旧列表挪走（替换 rename 被顶住时，挪是非替换操作，往往还能成功），
      // 再按原参数重启这一路：ffmpeg 的列表写入状态坏了时光挪文件它也不重建。
      try {
        fs.renameSync(pl, `${pl}.stale-${now.toString(36)}`);
      } catch (e) {
        /* 挪不动就靠重启时的清目录 */
      }
      console.log(`[recording-console] ${s.key} 播放列表停更 ${Math.round((now - st.mtimeMs) / 1000)} 秒，重启这一路转流`);
      const params = s.restart;
      stopHls(s.key);
      startHls(s.key, params).catch(() => {}).finally(() => {
        s.healing = false;
      });
    } catch (e) {
      /* 列表还没写出来或 stat 失败，下轮再看 */
    }
  }
}
setInterval(healStalePlaylists, 10000).unref?.();

// ---------------- HLS（实时直播 / 跟录） ----------------
function hlsKeyFor(kind, id) {
  return `${kind}-${id}`;
}

async function startHls(key, { input, label, kind, rateLimitBps = 0, inputArgs = [], outputArgs = [], tailFile = null, tailDir = null, onExit }) {
  const existing = hlsSessions.get(key);
  if (existing && existing.proc && !existing.proc.killed && existing.alive !== false) {
    existing.lastAccess = Date.now();
    return existing;
  }
  // 会话总数上限：每一路都是一个 ffmpeg，不能无限开；录制活跃时进一步收紧（至少保留 2 路）
  const baseMaxSessions = Math.max(1, (cfg.get().hls && cfg.get().hls.maxSessions) || 4);
  const maxSessions = computeHlsMaxSessions(baseMaxSessions, activeRecordings);
  let aliveCount = 0;
  for (const s of hlsSessions.values()) if (s.alive !== false) aliveCount++;
  if (aliveCount >= maxSessions) {
    const err = new Error(`播放路数已达上限（${maxSessions}），请先停止一路或稍后再试`);
    err.code = 'HLS_LIMIT';
    throw err;
  }
  const dir = ensureDir(path.join(hlsDir(), key));
  try {
    for (const f of await fs.promises.readdir(dir)) {
      try {
        await fs.promises.unlink(path.join(dir, f));
      } catch (e) {
        /* ignore */
      }
    }
  } catch (e) {
    /* ignore */
  }
  const c = cfg.get();
  const segSeconds = c.hls.segmentSeconds || 3;
  const listSize = c.hls.listSize || 12;
  const args = ['-hide_banner', '-loglevel', 'error', '-y', ...inputArgs, '-i', input, ...outputArgs, '-f', 'hls', '-hls_time', String(segSeconds), '-hls_list_size', String(listSize), '-hls_flags', 'delete_segments+omit_endlist+independent_segments', '-hls_segment_filename', path.join(dir, 'seg_%05d.ts'), path.join(dir, 'index.m3u8')];

  const proc = trackProc(spawn(cfg.ffmpegPath(), args, { windowsHide: true, env: cleanSpawnEnv() }));
  const session = { key, dir, proc, label, kind, startedAt: Date.now(), lastAccess: Date.now(), alive: true, error: null, tailFile, tailDir, rateLimitBps, onExit,
    // 停更自愈时按原参数重启这一路（输入地址/限速/跟录文件与目录都要原样带上）
    restart: { input, label, kind, rateLimitBps, inputArgs, outputArgs, tailFile, tailDir } };
  hlsSessions.set(key, session);

  // ffmpeg 先退出时，pump 再写管道会 EPIPE；不挂监听会变成 uncaughtException
  proc.stdin.on('error', () => {
    try {
      if (session.stopPump) session.stopPump();
    } catch (e) {
      /* ignore */
    }
  });

  let stderr = '';
  proc.stderr.on('data', (d) => {
    stderr += d.toString();
    if (stderr.length > 4000) stderr = stderr.slice(-4000);
  });
  proc.on('close', (code) => {
    session.alive = false;
    session.exitCode = code;
    if (code !== 0 && !session.stopped) session.error = stderr.trim().split('\n').slice(-3).join(' | ') || `ffmpeg 退出码 ${code}`;
    if (typeof session.onExit === 'function') {
      try {
        session.onExit(code);
      } catch (e) {
        /* ignore */
      }
    }
  });
  proc.on('error', (e) => {
    session.alive = false;
    session.error = e.message;
  });

  if (tailFile || tailDir) startTailPump(session, tailFile);
  return session;
}

// 录制切段后找出目录里最新的一段媒体文件；没切段时返回 null。
// 只接受常见录制扩展名且已写出一定字节的文件，避免读到刚创建的 0 字节空段。
async function pickNextTailFile(dir, currentFile) {
  if (!dir) return null;
  try {
    const names = await fs.promises.readdir(dir);
    let best = null;
    for (const name of names) {
      if (!/\.(flv|ts|m4s|mp4)$/i.test(name)) continue;
      const full = path.join(dir, name);
      try {
        const st = await fs.promises.stat(full);
        if (!st.isFile() || st.size < 1024) continue;
        if (!best || st.mtimeMs > best.mtimeMs) best = { path: full, mtimeMs: st.mtimeMs };
      } catch (e) { /* 文件刚被移走 */ }
    }
    return best && best.path !== currentFile ? best.path : null;
  } catch (e) {
    return null;
  }
}

// 跟着正在写入的文件读，边写边喂给 ffmpeg（按实时码率限速，避免一口气快进）
// 读文件/查大小都走异步：跟录期间每几百毫秒一次的同步读会把事件循环占住，HLS 分片跟着卡。
// 注意：带缓冲区的读在 Promise API 里只有 FileHandle.read（没有 fs.promises.read(fd,…)）
function startTailPump(session, file) {
  let fh = null;
  let currentFile = file;
  let pos = 0;
  let idleSince = Date.now();
  const buf = Buffer.alloc(256 * 1024);
  let stopped = false;
  session.stopPump = () => {
    stopped = true;
    if (fh) {
      const h = fh;
      fh = null;
      h.close().catch(() => {});
    }
  };

  const rate = async () => {
    // 目标：先快进追上文件尾部，之后按实时码率跟随（观众看到的就是「正在录的那一段」）
    let st = null;
    try {
      st = await fs.promises.stat(currentFile);
    } catch (e) {
      st = null;
    }
    const base = session.rateLimitBps > 0 ? session.rateLimitBps : 800 * 1024;
    if (!st) return base;
    const remaining = st.size - pos;
    const behind = remaining - base * 15; // 落后超过 15 秒就全速追
    if (behind > 0) return 60 * 1024 * 1024;
    return base;
  };

  const loop = async () => {
    if (stopped || !session.alive) return;
    if (!fh) {
      try {
        fh = await fs.promises.open(currentFile, 'r');
      } catch (e) {
        session.error = `打不开文件：${e.message}`;
        return;
      }
      if (stopped || !session.alive) {
        const h = fh;
        fh = null;
        if (h) h.close().catch(() => {});
        return;
      }
    }
    let n = 0;
    try {
      const r = await fh.read(buf, 0, buf.length, pos);
      n = r.bytesRead;
    } catch (e) {
      n = 0;
    }
    if (stopped || !session.alive) return;
    if (n > 0) {
      pos += n;
      idleSince = Date.now();
      const chunk = Buffer.from(buf.subarray(0, n));
      const bps = await rate();
      const waitMs = Math.round((n / bps) * 1000);
      if (stopped || !session.alive || session.proc.stdin.destroyed) return;
      let ok = true;
      try {
        ok = session.proc.stdin.write(chunk);
      } catch (e) {
        ok = false;
      }
      const next = () => setTimeout(() => loop().catch(() => {}), Math.max(0, waitMs));
      if (ok) next();
      else session.proc.stdin.once('drain', next);
      return;
    }
    // 读到文件尾：先看录制引擎是否已切到下一段，保持跟录连续不中断
    if (session.tailDir) {
      const nextFile = await pickNextTailFile(session.tailDir, currentFile);
      if (nextFile) {
        if (fh) {
          const h = fh;
          fh = null;
          h.close().catch(() => {});
        }
        currentFile = nextFile;
        pos = 0;
        idleSince = Date.now();
        setTimeout(() => loop().catch(() => {}), 100);
        return;
      }
    }
    // 读到文件尾：等新数据
    if (Date.now() - idleSince > 180000) {
      try {
        session.proc.stdin.end();
      } catch (e) {
        /* ignore */
      }
      return;
    }
    setTimeout(() => loop().catch(() => {}), 400);
  };
  loop().catch(() => {});
}

function hlsSession(key) {
  return hlsSessions.get(key) || null;
}

function touchHls(key) {
  const s = hlsSessions.get(key);
  if (s) s.lastAccess = Date.now();
  return s;
}

function stopHls(key) {
  const s = hlsSessions.get(key);
  if (!s) return false;
  s.stopped = true;
  try {
    if (s.stopPump) s.stopPump();
  } catch (e) {
    /* ignore */
  }
  try {
    s.proc.kill();
  } catch (e) {
    /* ignore */
  }
  s.alive = false;
  hlsSessions.delete(key);
  return true;
}

function listHls() {
  return [...hlsSessions.values()].map((s) => ({ key: s.key, kind: s.kind, label: s.label, alive: s.alive, error: s.error, startedAt: s.startedAt, lastAccess: s.lastAccess }));
}

setInterval(() => {
  // 录制活跃时阈值减半，空闲转流尽快让出 CPU/带宽；每轮按当前活跃录制数重新计算
  const idle = computeHlsIdleTimeoutMs(cfg.get().hls.idleTimeoutMs || 90000, activeRecordings);
  const now = Date.now();
  for (const [key, s] of hlsSessions) {
    if (now - s.lastAccess > idle) {
      stopHls(key);
      try {
        fs.rmSync(s.dir, { recursive: true, force: true });
      } catch (e) {
        /* ignore */
      }
    }
  }
}, 15000).unref?.(); // 与其他周期任务一致：不单独阻止进程退出（服务端由 HTTP 监听保持存活）

// ---------------- 缩略图 ----------------
function thumbPath(session) {
  return path.join(thumbDir(), `${session.id}.jpg`);
}

// 同一场次同时来多个封面请求时，只跑一次 ffmpeg
const thumbJobs = new Map();

async function ensureThumb(session) {
  const out = thumbPath(session);
  if (fs.existsSync(out)) return out;
  // 引擎在录制完成时已预热封面并写进 sidecar.thumb：直接复用该文件，不再现截（不做拷贝，server 直接 sendFile）
  // 校验存在且非空：文件夹被清理/写坏成 0 字节时回退到下面的按需生成
  const prewarmed = session.meta && typeof session.meta.thumb === 'string' ? session.meta.thumb : '';
  if (prewarmed) {
    try {
      const st = fs.statSync(prewarmed);
      if (st.isFile() && st.size > 0) return prewarmed;
    } catch (e) {
      /* sidecar 指向的封面不存在/不可读：回退按需生成 */
    }
  }
  const running = thumbJobs.get(session.id);
  if (running) return running;
  const file = session.files[0];
  if (!file) return null;
  // 先写到临时文件再改名，避免别的请求读到写了一半的 JPEG（那种图会解析失败，前端就会闪一下占位图标）
  // 注意临时名也必须以 .jpg 结尾，ffmpeg 是靠扩展名判断输出格式的
  const tmp = path.join(thumbDir(), `${session.id}.${Date.now()}.tmp.jpg`);
  const p = runLimited(
    () =>
      (async () => {
        try {
          // 取 10% 时长处（2~30 秒）作为兜底封面：长直播第 2 秒常是黑屏/加载画面
          const info = await probe(file.path);
          const dur = info && Number.isFinite(info.duration) && info.duration > 0 ? info.duration : 0;
          const seekSec = dur > 0 ? Math.max(2, Math.min(30, Math.round(dur * 0.1))) : 2;
          const args = ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(seekSec), '-i', file.path, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', tmp];
          const err = await new Promise((resolve) => {
            const proc = trackProc(spawn(cfg.ffmpegPath(), args, { windowsHide: true, env: cleanSpawnEnv() }));
            let stderr = '';
            proc.stderr.on('data', (d) => (stderr += d.toString()));
            proc.on('error', (e) => resolve(e.message));
            proc.on('close', (code) => resolve(code === 0 ? null : stderr.trim() || `ffmpeg ${code}`));
          });
          if (err || !fs.existsSync(tmp)) {
            try {
              fs.unlinkSync(tmp);
            } catch (e) {
              /* ignore */
            }
            return null;
          }
          try {
            fs.renameSync(tmp, out);
          } catch (e) {
            try {
              fs.unlinkSync(tmp);
            } catch (e2) {
              /* ignore */
            }
            return fs.existsSync(out) ? out : null;
          }
          return out;
        } finally {
          thumbJobs.delete(session.id);
        }
      })()
  );
  thumbJobs.set(session.id, p);
  return p;
}

// ---------------- Range 传输 ----------------
async function sendFile(req, res, file, { contentType = 'video/mp4', download = null, cacheControl = 'no-cache' } = {}) {
  let st;
  try {
    st = await fs.promises.stat(file);
  } catch (e) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: '文件不存在' }));
  }
  const total = st.size;
  servedAt.set(file, Date.now());
  const type = contentType || 'application/octet-stream';
  const etag = `"${total.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    ETag: etag,
    'Last-Modified': new Date(st.mtimeMs).toUTCString()
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  if (download) {
    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(download)}`;
  }
  const range = req.headers.range;
  if (range) {
    // 只处理单区间；多区间等不认识的语法按 RFC 允许的方式忽略，回退 200 全量
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (m && (m[1] !== '' || m[2] !== '')) {
      let start, end;
      if (m[1] === '') {
        // 后缀字节：bytes=-N 表示「最后 N 字节」（Safari/AVPlayer 探测文件尾常用）
        const n = parseInt(m[2], 10);
        if (!Number.isFinite(n) || n <= 0) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          return res.end();
        }
        start = Math.max(0, total - n);
        end = total - 1;
      } else {
        start = parseInt(m[1], 10);
        end = m[2] !== '' ? parseInt(m[2], 10) : total - 1;
      }
      if (!Number.isFinite(start) || start < 0) start = 0;
      if (!Number.isFinite(end) || end >= total) end = total - 1;
      if (start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(file, { start, end });
      stream.on('error', () => res.destroy());
      // 客户端中途断开（hls.js 重试/换流、手机切走）时必须关文件流：
      // 泄漏的句柄在 Windows 上会顶住 ffmpeg 的播放列表 rename、顶住旧成品清理
      res.on('close', () => stream.destroy());
      return stream.pipe(res);
    }
  }
  headers['Content-Length'] = total;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  return stream.pipe(res);
}

module.exports = {
  probe,
  ensureDir,
  mp4State,
  mp4VersionPath,
  enqueueRemux,
  retryRemux,
  remuxJob,
  mp4Paths,
  activeRemuxSessionIds,
  pumpRemuxQueue,
  startHls,
  pickNextTailFile,
  hlsSession,
  touchHls,
  stopHls,
  listHls,
  hlsKeyFor,
  ensureThumb,
  thumbPath,
  sendFile,
  statSig,
  cleanupMp4Cache,
  shutdownAll,
  // O-15 活跃录制感知
  setActiveRecordingCount,
  getActiveRecordingCount,
  computeRemuxLimit,
  computeHlsIdleTimeoutMs,
  computeHlsMaxSessions,
  LOW_PRIORITY_APPLIED
};
