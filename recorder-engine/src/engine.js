// engine.js - 无头录制引擎：复用 @bililive-tools 系列录制器 + liveManager，去掉弹幕/通知/上传/Electron 依赖
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';

// 事件循环延迟直方图（/metrics 用；进程生命周期内持续统计）
const eventLoopHistogram = monitorEventLoopDelay({ resolution: 20 });
eventLoopHistogram.enable();

// 录制后端源码整包拷自上游开源录制组件（见 recorder-engine/vendor/recorder-core/PATCHES.md 来源与许可），位于 recorder-engine/vendor/recorder-core
import {
  createRecorderManager,
  setFFMPEGPath,
  setMesioPath,
  setBililivePath,
  FFmpegDownloader
} from '../vendor/recorder-core/packages/liveManager/src/index.ts';
import { provider as providerForDouYu } from '../vendor/recorder-core/packages/DouYuRecorder/src/index.ts';
import { provider as providerForHuYa } from '../vendor/recorder-core/packages/HuYaRecorder/src/index.ts';
import { provider as providerForBiliBili } from '../vendor/recorder-core/packages/BilibiliRecorder/src/index.ts';
import { provider as providerForDouYin } from '../vendor/recorder-core/packages/DouYinRecorder/src/index.ts';
import { provider as providerForXHS } from '../vendor/recorder-core/packages/XHSRecorder/src/index.ts';
import { provider as providerForTikTok } from '../vendor/recorder-core/packages/TikTokRecorder/src/index.ts';

import { readAppConfig, resolveRecorderConfigFromApp, readRecorderSecrets, applySecretCookies } from './config.js';
import { resolveRoomConfig, pickRoomFields, isSupportedProvider } from './resolve.js';
import { createRoomsStore, createStateWriter, ensureDir } from './store.js';
import { createHistoryStore } from './history.js';
import {
  groupCompletedSessions,
  genSessionBaseName,
  localDateStr,
  mergeSessionFiles,
  isAppHeartbeatFresh,
  DEFAULT_MERGE_DELAY_MS,
  DEFAULT_WINDOW_MS
} from './autoMerge.js';

const DEFAULT_PROVIDERS = [providerForDouYu, providerForHuYa, providerForBiliBili, providerForDouYin, providerForXHS, providerForTikTok];
const CONFIG_KEY_BY_PROVIDER = { Bilibili: 'bilibili', DouYin: 'douyin', HuYa: 'huya', DouYu: 'douyu', XHS: 'xhs', TikTok: 'tiktok' };

/** 运行时/身份字段：热更新写回 recorder 实例时必须排除，避免覆盖运行状态 */
const RUNTIME_RECORDER_FIELDS = new Set([
  'id', 'channelId', 'providerId', 'extra', 'cache', 'recordHandle', 'liveInfo', 'state',
  'availableStreams', 'availableSources', 'usedStream', 'usedSource', 'timeline', 'appendTimeline'
]);

function omitRuntime(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (RUNTIME_RECORDER_FIELDS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function clonePlain(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * 修正 ffmpeg 停止方式：上游 对 .ts 输出发 SIGINT，但老版 ffmpeg（App 内置 2018 构建）
 * 在 Windows 上收到 SIGINT 会直接退出、不刷盘，留下 0 字节文件；统一改为写 q 并等到进程退出后再收尾改名。
 */
function patchFfmpegDownloaderStop() {
  if (FFmpegDownloader.prototype.__vmStopPatched) return;
  FFmpegDownloader.prototype.__vmStopPatched = true;
  FFmpegDownloader.prototype.stop = async function stopPatched() {
    try { this.timeoutChecker?.stop?.(); } catch { /* ignore */ }
    const proc = this.command?.ffmpegProc;
    if (proc && proc.exitCode === null && !proc.killed) {
      try { proc.stdin?.write('q'); } catch { /* ignore */ }
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          finish();
        }, 8000);
        proc.once('exit', finish);
        if (typeof timer.unref === 'function') timer.unref();
      });
    }
    try { await this.streamManager?.handleVideoCompleted?.(); } catch { /* ignore */ }
  };
}

/** 找到已存在的最近祖先目录，用于对尚未创建的录制目录查磁盘余量 */
function existingAncestor(dir) {
  let cur = path.resolve(String(dir || '.'));
  for (let i = 0; i < 64; i++) {
    try { if (fs.existsSync(cur)) return cur; } catch { /* ignore */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function freeDiskBytesFor(dir) {
  try {
    const target = existingAncestor(dir);
    if (!target) return null;
    const st = fs.statfsSync(target);
    const bavail = Number(st.bavail);
    const bsize = Number(st.bsize);
    if (!Number.isFinite(bavail) || !Number.isFinite(bsize)) return null;
    return bavail * bsize;
  } catch {
    return null;
  }
}

/** 场次元数据 sidecar：与录制文件同目录的 <file>.meta.json，供录像库脱离历史表直接归并场次 */
function sidecarPathFor(videoFile) {
  return `${videoFile}.meta.json`;
}

function writeVideoSidecar(videoFile, meta) {
  try {
    const target = sidecarPathFor(videoFile);
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...meta }), 'utf8');
    fs.renameSync(tmp, target);
  } catch (e) {
    log('warn', `写入场次元数据失败：${e?.message || e}`);
  }
}

function readVideoSidecar(videoFile) {
  try {
    const raw = fs.readFileSync(sidecarPathFor(videoFile), 'utf8');
    const j = JSON.parse(raw);
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

// ---- 封面缩略图预热（录制完成即生成，录像库封面请求直接复用，不再等首次请求现截） ----
const THUMB_TIMEOUT_MS = 20000;

/** 封面输出路径：dataDir/thumbs/<sha1(录制文件路径)>.jpg（同一文件稳定映射，重跑可复用） */
function thumbTargetFor(dataDir, videoFile) {
  const hash = crypto.createHash('sha1').update(String(videoFile)).digest('hex');
  const dir = path.join(dataDir, 'thumbs');
  return { hash, dir, thumbPath: path.join(dir, `${hash}.jpg`) };
}

/** 文件存在、非空且是 JPEG（FF D8 头）——避免把 0 字节/半成品/非图片当封面 */
function isValidThumbFile(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size < 4) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(2);
      const n = fs.readSync(fd, head, 0, 2, 0);
      return n === 2 && head[0] === 0xff && head[1] === 0xd8;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** 跑一次 ffmpeg：成功 resolve(null)，失败 resolve(错误摘要)；超时/杀进程统一走回调，不抛异常 */
function execFfmpegQuiet(ffmpegPath, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile(ffmpegPath, args, { timeout: timeoutMs, windowsHide: true }, (err, _stdout, stderr) => {
        if (!err) return resolve(null);
        const detail = String(stderr || '').trim().split('\n').slice(-2).join(' | ');
        resolve(detail || err.message || String(err));
      });
    } catch (e) {
      resolve(e?.message || String(e));
    }
  });
}

/**
 * 生成录制文件封面：ffmpeg 抽第 2 秒一帧缩放到 480 宽 JPEG，先写临时文件再原子改名。
 * 附加物：ffmpeg 未配置 / 文件不存在 / 抽帧失败只记 warn 并返回 null（调用方不写 thumb），不影响录制与历史。
 * 很短的文件在 -ss 2 处可能没有输出：回退一次 -ss 0 再试。
 */
async function generateVideoThumb({ dataDir, ffmpegPath, videoFile, log = () => {} }) {
  if (!ffmpegPath) return null;
  const { hash, dir, thumbPath } = thumbTargetFor(dataDir, videoFile);
  if (isValidThumbFile(thumbPath)) return thumbPath; // 已有有效封面：直接复用
  if (!fs.existsSync(videoFile)) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    log('warn', `创建封面目录失败（已跳过封面预热）：${e?.message || e}`);
    return null;
  }
  let lastErr = '';
  for (const ss of [2, 0]) {
    // 临时文件名必须以 .jpg 结尾（ffmpeg 靠扩展名判断输出格式）
    const tmp = path.join(dir, `${hash}.${process.pid}.${Date.now().toString(36)}.${ss}.tmp.jpg`);
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(ss), '-i', videoFile, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', tmp];
    const err = await execFfmpegQuiet(ffmpegPath, args, THUMB_TIMEOUT_MS);
    if (!err && isValidThumbFile(tmp)) {
      try {
        fs.renameSync(tmp, thumbPath);
        return thumbPath;
      } catch (e) {
        lastErr = `重命名封面失败：${e?.message || e}`;
        // 目标可能已被并发生成/旧缓存占好且有效：直接复用
        if (isValidThumbFile(thumbPath)) {
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
          return thumbPath;
        }
      }
    } else {
      lastErr = err ? `ffmpeg：${err}` : `-ss ${ss} 未产出有效帧`;
    }
    try { fs.unlinkSync(tmp); } catch { /* 临时文件不存在/删不掉都不影响主流程 */ }
  }
  log('warn', `生成封面失败（已跳过，不影响录制）：${videoFile}：${lastErr || '未知错误'}`);
  return null;
}

function probeDuration(file, { ffprobePath, ffmpegPath }) {
  return new Promise((resolve) => {
    const finish = (v) => resolve(Number.isFinite(v) && v > 0 ? Math.floor(v) : null);
    const bin = ffprobePath && fs.existsSync(ffprobePath) ? ffprobePath : null;
    if (bin) {
      execFile(bin, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { timeout: 15000, windowsHide: true }, (err, stdout) => {
        if (err) return finish(null);
        finish(Number(String(stdout).trim()));
      });
      return;
    }
    if (!ffmpegPath) return finish(null);
    // 没有 ffprobe 时退回 ffmpeg -i 解析 stderr 里的 Duration
    execFile(ffmpegPath, ['-hide_banner', '-i', file], { timeout: 15000, windowsHide: true }, (_err, _stdout, stderr) => {
      const m = String(stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (!m) return finish(null);
      finish(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
    });
  });
}

function normalizeRoom(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const providerId = String(raw.providerId || '');
  const channelId = String(raw.channelId ?? '').trim();
  if (!isSupportedProvider(providerId) || !channelId) return null;
  const picked = pickRoomFields(raw);
  const id = typeof raw.id === 'string' && raw.id ? raw.id : crypto.randomUUID();
  const extra = picked.extra && typeof picked.extra === 'object' ? { ...picked.extra } : {};
  if (!extra.createTimestamp) extra.createTimestamp = typeof raw.createTimestamp === 'number' ? raw.createTimestamp : Date.now();
  return {
    ...picked,
    id,
    providerId,
    channelId,
    remarks: typeof raw.remarks === 'string' ? raw.remarks : '',
    disableAutoCheck: !!raw.disableAutoCheck,
    extra
  };
}

/**
 * @param {object} opts
 * @param {string} opts.appConfigPath App config.json 路径（只读）
 * @param {string} opts.dataDir 录播数据目录（rooms.json / state.json / history.jsonl）
 * @param {string} opts.ffmpegPath ffmpeg 可执行文件
 * @param {string} [opts.ffprobePath] 可选 ffprobe
 * @param {string} [opts.bililivePath] BililiveRecorder.Cli.exe（recorderType=bililive 时使用）
 * @param {string} [opts.mesioPath] mesio.exe（recorderType=mesio 时使用）
 * @param {string} [opts.secretsPath] 录播 Cookie 密钥文件（默认 dataDir/secrets.json）
 * @param {(level:string,msg:string)=>void} [opts.log]
 */
export async function createEngine(opts) {
  const { appConfigPath, dataDir, ffmpegPath, ffprobePath, bililivePath, mesioPath, log = () => {} } = opts;
  const secretsPath = opts.secretsPath || path.join(dataDir, 'secrets.json');
  // 录完即合下沉：定时周期（默认 30s；<=0 关闭定时器）与场次结束后的稳定等待时长（默认 90s）
  const autoMergeTickMs = opts.autoMergeTickMs === undefined ? 30000 : (Number.isFinite(Number(opts.autoMergeTickMs)) ? Number(opts.autoMergeTickMs) : 30000);
  const autoMergeDelayMs = opts.autoMergeDelayMs === undefined
    ? DEFAULT_MERGE_DELAY_MS
    : (Number.isFinite(Number(opts.autoMergeDelayMs)) ? Math.max(0, Number(opts.autoMergeDelayMs)) : DEFAULT_MERGE_DELAY_MS);
  const PROVIDERS = Array.isArray(opts.providers) && opts.providers.length ? opts.providers : DEFAULT_PROVIDERS;
  ensureDir(dataDir);
  patchFfmpegDownloaderStop();
  if (ffmpegPath) setFFMPEGPath(ffmpegPath);
  if (bililivePath) setBililivePath(bililivePath);
  if (mesioPath) setMesioPath(mesioPath);

  const startedAt = Date.now();
  const history = createHistoryStore(dataDir);
  const interrupted = history.markInterruptedOnStartup();
  if (interrupted) log('info', `启动恢复：${interrupted} 条未收尾录制记录已标记为 interrupted`);
  const roomsStore = createRoomsStore(dataDir);
  const stateWriter = createStateWriter(dataDir);

  // 首次启动/历史遗留：规范化 rooms.json，丢弃无效（缺平台/房间号）与已下线平台记录
  let roomsChanged = false;
  const normalizedRooms = [];
  for (const raw of roomsStore.list()) {
    const room = normalizeRoom(raw);
    if (!room) {
      roomsChanged = true;
      log('warn', `忽略无效直播间配置：${JSON.stringify({ providerId: raw?.providerId, channelId: raw?.channelId })}`);
      continue;
    }
    if (room.id !== raw.id || !raw.providerId) roomsChanged = true;
    normalizedRooms.push(room);
  }
  if (roomsChanged) {
    // 通过整表回写保持 rooms.json 与内存一致
    const all = roomsStore.list();
    for (const old of [...all]) {
      const kept = normalizedRooms.find((r) => r.id === old.id);
      if (kept) roomsStore.update(old.id, kept);
      else roomsStore.remove(old.id);
    }
    for (const room of normalizedRooms) {
      if (!roomsStore.get(room.id)) roomsStore.add(room);
    }
  }

  // 录播 Cookie 密钥：平台级来自 secrets.json（叠加 config.json 中残留明文），房间级来自 secrets 或旧 rooms.json（内存保留并从磁盘剥离）
  let secrets = readRecorderSecrets(secretsPath);
  const legacyRoomCookies = new Map();
  for (const room of roomsStore.list()) {
    if (typeof room.cookie === 'string' && room.cookie.trim()) {
      const key = `${String(room.providerId)}|${String(room.channelId).trim()}`;
      if (!legacyRoomCookies.has(key)) legacyRoomCookies.set(key, room.cookie.trim());
      roomsStore.update(room.id, { cookie: undefined });
    } else if (Object.prototype.hasOwnProperty.call(room, 'cookie')) {
      roomsStore.update(room.id, { cookie: undefined });
    }
  }
  const roomCookieOf = (room) => {
    if (!room) return '';
    const key = `${String(room.providerId)}|${String(room.channelId).trim()}`;
    return (secrets.roomCookies && secrets.roomCookies[key]) || legacyRoomCookies.get(key) || '';
  };
  const withRoomCookie = (room) => {
    const cookie = roomCookieOf(room);
    return cookie ? { ...room, cookie } : room;
  };

  let appConfig = readAppConfig(appConfigPath);
  let cfg = applySecretCookies(resolveRecorderConfigFromApp(appConfig), secrets);
  const stateMsg = new Map();

  const buildManagerOptions = (recorderCfg) => {
    const providerCheckConfig = {};
    for (const p of PROVIDERS) {
      const pconf = recorderCfg[CONFIG_KEY_BY_PROVIDER[p.id]] || {};
      providerCheckConfig[p.id] = {
        autoCheckInterval: (pconf.checkInterval ?? recorderCfg.checkInterval) * 1000,
        maxThreadCount: pconf.maxThreadCount ?? recorderCfg.maxThreadCount,
        waitTime: pconf.waitTime ?? recorderCfg.waitTime
      };
    }
    return {
      providers: PROVIDERS,
      autoRemoveSystemReservedChars: true,
      autoCheckInterval: recorderCfg.checkInterval * 1000,
      savePathRule: path.join(recorderCfg.savePath, recorderCfg.nameRule),
      biliBatchQuery: false,
      recordRetryImmediately: recorderCfg.recordRetryImmediately,
      maxThreadCount: recorderCfg.maxThreadCount,
      waitTime: recorderCfg.waitTime,
      providerCheckConfig
    };
  };

  const manager = createRecorderManager(buildManagerOptions(cfg));

  const clientRecorder = (r) => {
    const li = r.liveInfo ? { ...r.liveInfo } : null;
    let rh = null;
    if (r.recordHandle) {
      const h = r.recordHandle;
      rh = {
        id: h.id,
        stream: h.stream,
        source: h.source,
        recorderType: h.recorderType,
        url: h.url,
        savePath: h.savePath,
        progress: h.progress
      };
    }
    const msg = stateMsg.get(r.id);
    // 房间级覆写（仅列出 rooms.json 里确实配置过的字段，供 UI 展示/编辑）
    const rawRoom = roomsStore.get(r.id) || {};
    const overrides = {};
    for (const k of ['quality', 'segment', 'recorderType']) {
      const v = rawRoom[k];
      if (v !== undefined && v !== null && v !== '') overrides[k] = v;
    }
    return {
      id: r.id,
      providerId: r.providerId,
      channelId: r.channelId,
      remarks: r.remarks,
      disableAutoCheck: r.disableAutoCheck,
      channelURL: typeof r.getChannelURL === 'function' ? r.getChannelURL() : '',
      state: r.state,
      liveInfo: li,
      recordHandle: rh,
      extra: r.extra || {},
      usedSource: r.usedSource,
      usedStream: r.usedStream,
      tempStopIntervalCheck: !!r.tempStopIntervalCheck,
      onlyAudio: !!r.onlyAudio,
      stateMsg: msg?.msg || '',
      stateMsgAt: msg?.at || null,
      overrides
    };
  };

  function buildSnapshot() {
    const rooms = {};
    for (const r of manager.recorders) {
      const c = clientRecorder(r);
      rooms[r.id] = {
        providerId: c.providerId,
        channelId: c.channelId,
        state: c.state,
        stateMsg: c.stateMsg,
        liveInfo: c.liveInfo,
        recordHandle: c.recordHandle,
        updatedAt: Date.now()
      };
    }
    return {
      version: 1,
      updatedAt: Date.now(),
      engine: { pid: process.pid, startedAt },
      recordingCount: manager.recorders.filter((r) => r.recordHandle != null).length,
      rooms
    };
  }
  const scheduleState = (delay = 800) => stateWriter.schedule(buildSnapshot, delay);

  const lastStateKey = new Map();

  // ---- 录制护栏：并发上限 + 磁盘余量（自动/手动开始前都检查；录制中低磁盘自动优雅停录） ----
  function activeRecordingCount(excludeId) {
    return manager.recorders.filter((r) => r.recordHandle && r.id !== excludeId).length;
  }

  function checkConcurrencyGuard(excludeId) {
    const max = Number(cfg.maxConcurrentRecordings);
    if (!(max > 0)) return null;
    if (activeRecordingCount(excludeId) >= max) return `已达最大同时录制数（${max}），已跳过录制`;
    return null;
  }

  function checkDiskGuard() {
    const minGb = Number(cfg.minFreeDiskGb);
    if (!(minGb > 0)) return null;
    const free = freeDiskBytesFor(cfg.savePath);
    if (free == null) return null;
    if (free < minGb * 1024 ** 3) {
      return `磁盘剩余空间不足（剩余 ${(free / 1024 ** 3).toFixed(1)} GB，低于阈值 ${minGb} GB），已跳过录制`;
    }
    return null;
  }

  function startGuardReason(excludeId) {
    return checkConcurrencyGuard(excludeId) || checkDiskGuard();
  }

  // 检查失败退避：连续失败按检查间隔指数退避（上限 5 分钟），成功或手动操作后清零
  const checkFailures = new Map();
  const checkSkipUntil = new Map();

  function recordCheckSuccess(recorderId) {
    if (checkFailures.has(recorderId) || checkSkipUntil.has(recorderId)) {
      checkFailures.delete(recorderId);
      checkSkipUntil.delete(recorderId);
    }
  }

  function recordCheckFailure(recorder, err) {
    const fails = (checkFailures.get(recorder.id) || 0) + 1;
    checkFailures.set(recorder.id, fails);
    const baseMs = Math.max(10_000, Number(cfg.checkInterval || 20) * 1000);
    const delay = Math.min(5 * 60 * 1000, baseMs * 2 ** Math.min(4, fails - 1));
    checkSkipUntil.set(recorder.id, Date.now() + delay);
    log('warn', `[${recorder.remarks || recorder.channelId}] 检查失败（连续 ${fails} 次），${Math.round(delay / 1000)}s 内跳过自动检查：${err?.message || err}`);
  }

  let diskCheckBusy = false;
  async function checkDiskDuringRecording() {
    if (diskCheckBusy) return;
    const minGb = Number(cfg.minFreeDiskGb);
    if (!(minGb > 0)) return;
    const active = manager.recorders.filter((r) => r.recordHandle);
    if (!active.length) return;
    const free = freeDiskBytesFor(cfg.savePath);
    if (free == null || free >= minGb * 1024 ** 3) return;
    diskCheckBusy = true;
    const message = `磁盘剩余空间不足（剩余 ${(free / 1024 ** 3).toFixed(1)} GB，低于阈值 ${minGb} GB），已自动停止录制`;
    log('error', message);
    try {
      for (const r of active) {
        try {
          await r.recordHandle.stop(message);
          stateMsg.set(r.id, { msg: message, at: Date.now() });
        } catch { /* 单个房间停止失败不阻塞其它房间 */ }
      }
      scheduleState(300);
    } finally {
      diskCheckBusy = false;
    }
  }

  const diskGuardTimer = setInterval(() => { void checkDiskDuringRecording(); }, 60 * 1000);
  if (typeof diskGuardTimer.unref === 'function') diskGuardTimer.unref();

  function attachRecorder(recorder) {
    if (!recorder || typeof recorder.on !== 'function') return;
    // 包裹平台检查函数：自动检查与手动开始统一受并发/磁盘护栏约束
    if (typeof recorder.checkLiveStatusAndRecord === 'function' && !recorder.__vmGuarded) {
      const originalCheck = recorder.checkLiveStatusAndRecord;
      recorder.checkLiveStatusAndRecord = async function guardedCheck(opts = {}) {
        if (recorder.recordHandle) return originalCheck.call(this, opts);
        const manual = !!(opts && opts.isManualStart);
        if (manual) {
          // 手动开始/切割不受失败退避限制，并重置退避状态
          checkFailures.delete(recorder.id);
          checkSkipUntil.delete(recorder.id);
        } else {
          const skipUntil = checkSkipUntil.get(recorder.id) || 0;
          if (skipUntil > Date.now()) return null;
        }
        const reason = startGuardReason(recorder.id);
        if (reason) {
          recorder.emit('stateChange', { state: 'check-error', msg: reason });
          log('warn', `[${recorder.remarks || recorder.channelId}] ${reason}`);
          if (manual) throw new Error(reason);
          return null;
        }
        try {
          const res = await originalCheck.call(this, opts);
          recordCheckSuccess(recorder.id);
          return res;
        } catch (err) {
          if (manual) throw err;
          recordCheckFailure(recorder, err);
          throw err;
        }
      };
      recorder.__vmGuarded = true;
    }
    recorder.on('stateChange', ({ state, msg }) => {
      const text = msg ? String(msg) : '';
      if (text) stateMsg.set(recorder.id, { msg: text, at: Date.now() });
      else if (state === 'idle') stateMsg.delete(recorder.id);
      // 平台每次检查都会发 idle：只有状态/提示真的变化才落盘，避免每轮检查都全量写 state.json
      const key = `${state}|${text}`;
      if (lastStateKey.get(recorder.id) === key) return;
      lastStateKey.set(recorder.id, key);
      scheduleState(300);
    });
  }

  // ---- manager 事件：历史记录 + 状态落盘 ----
  manager.on('RecordStart', ({ recorder }) => {
    const r = manager.getRecorder(recorder.id);
    if (r) {
      if (!r.extra || typeof r.extra !== 'object') r.extra = {};
      r.extra.lastRecordTime = Date.now();
    }
    log('info', `开始录制 ${recorder.remarks || recorder.channelId} (${recorder.providerId}/${recorder.channelId})`);
    scheduleState(300);
  });

  manager.on('RecordStop', ({ recorder, reason }) => {
    log('info', `停止录制 ${recorder.remarks || recorder.channelId}${reason ? `：${reason}` : ''}`);
    scheduleState(300);
  });

  manager.on('videoFileCreated', ({ recorder, filename, rawFilename }) => {
    const liveInfo = recorder?.liveInfo || {};
    const recordStartTime = Date.now();
    try {
      history.addWithStreamer({
        live_start_time: liveInfo.liveStartTime ? new Date(liveInfo.liveStartTime).getTime() : null,
        live_id: liveInfo.liveId ?? null,
        record_start_time: recordStartTime,
        room_id: recorder.channelId,
        title: liveInfo.title || '',
        video_file: filename,
        name: liveInfo.owner || recorder.remarks || '',
        platform: recorder.providerId
      });
    } catch (e) {
      log('error', `写入录制历史失败：${e?.message || e}`);
    }
    writeVideoSidecar(filename, {
      status: 'recording',
      platform: recorder.providerId || '',
      channelId: String(recorder.channelId ?? ''),
      roomId: String(recorder.channelId ?? ''),
      owner: liveInfo.owner || recorder.remarks || '',
      title: liveInfo.title || '',
      liveId: liveInfo.liveId ?? null,
      liveStartTime: liveInfo.liveStartTime ? new Date(liveInfo.liveStartTime).getTime() : null,
      recordStartTime,
      recordEndTime: null,
      durationSec: null,
      updatedAt: recordStartTime
    });
    log('info', `创建录制文件：${filename}${rawFilename && rawFilename !== filename ? `（源 ${rawFilename}）` : ''}`);
    scheduleState(300);
  });

  manager.on('videoFileCompleted', async ({ recorder, filename }) => {
    const liveInfo = recorder?.liveInfo || {};
    const endTime = Date.now();
    let duration = null;
    try {
      duration = await probeDuration(filename, { ffprobePath, ffmpegPath });
    } catch { /* ignore */ }
    try {
      history.upadteLive(
        { video_file: filename, live_id: liveInfo.liveId ?? null },
        { record_end_time: endTime, video_duration: duration, status: 'completed' }
      );
    } catch (e) {
      log('error', `更新录制历史失败：${e?.message || e}`);
    }
    const prev = readVideoSidecar(filename) || {};
    // 之前预热过且仍然有效的封面沿用；失效（被清理/损坏）的不带进 completed sidecar，交给下面重新生成
    const prevThumb = typeof prev.thumb === 'string' && prev.thumb && isValidThumbFile(prev.thumb) ? prev.thumb : undefined;
    writeVideoSidecar(filename, {
      ...prev,
      status: 'completed',
      platform: liveInfo.platform || prev.platform || recorder?.providerId || '',
      channelId: String(recorder?.channelId ?? prev.channelId ?? ''),
      roomId: String(recorder?.channelId ?? prev.roomId ?? ''),
      owner: liveInfo.owner || recorder?.remarks || prev.owner || '',
      title: liveInfo.title || prev.title || '',
      liveId: liveInfo.liveId ?? prev.liveId ?? null,
      recordEndTime: endTime,
      durationSec: duration != null ? Number(duration) : prev.durationSec ?? null,
      thumb: prevThumb,
      updatedAt: Date.now()
    });
    log('info', `录制文件完成：${filename}${duration ? `（${duration}s）` : ''}`);
    scheduleState(300);

    // 封面预热：先让 status=completed 落盘（历史/列表不被封面生成阻塞），再异步抽帧并把 thumb 回写进 sidecar。
    // 失败只记 warn，不写 thumb（录像库仍可按需现截）。
    try {
      const thumb = await generateVideoThumb({ dataDir, ffmpegPath, videoFile: filename, log });
      if (thumb) {
        const cur = readVideoSidecar(filename) || {};
        writeVideoSidecar(filename, { ...cur, thumb, updatedAt: Date.now() });
      }
    } catch (e) {
      log('warn', `预热封面异常（已忽略，不影响录制）：${e?.message || e}`);
    }
  });

  // 录制进度只在内存中供列表接口读取，不再触发 state.json 全量落盘（避免录制期间高频同步写）
  manager.on('RecorderDebugLog', ({ recorder, text, type }) => {
    if (!text) return;
    // FFmpeg/专用引擎的逐行输出量很大：默认只保留错误级日志，排查时用 VM_RECORDER_DEBUG=1 打开全量
    if (type !== 'error' && process.env.VM_RECORDER_DEBUG !== '1') return;
    log(type === 'error' ? 'error' : 'debug', `[${recorder?.remarks || recorder?.channelId || 'recorder'}] ${text}`);
  });

  manager.on('error', (err) => {
    log('error', `manager error ${err?.source || ''}: ${err?.err?.message || err?.message || String(err?.err || err)}`);
  });

  function hydrateLastRecordTimes() {
    const map = history.lastRecordTimes();
    for (const r of manager.recorders) {
      const t = map.get(`${r.providerId}|${r.channelId}`);
      if (t) {
        if (!r.extra || typeof r.extra !== 'object') r.extra = {};
        r.extra.lastRecordTime = t;
      }
    }
  }

  // 启动时按 rooms.json 建立录制器（不触发录制；自动监控由检查循环负责）
  for (const room of roomsStore.list()) {
    const resolved = resolveRoomConfig(cfg, withRoomCookie(room));
    if (!resolved) continue;
    try {
      const recorder = manager.addRecorder(resolved);
      attachRecorder(recorder);
    } catch (e) {
      log('error', `加载直播间失败 ${room.remarks || room.channelId}：${e?.message || e}`);
    }
  }
  hydrateLastRecordTimes();
  if (cfg.autoRecord) manager.startCheckLoop();

  // ---- 引擎对外操作 ----
  function requireRecorder(id) {
    const r = manager.getRecorder(id);
    if (!r) throw new Error('未找到录制器');
    return r;
  }

  async function addRecorder(args) {
    const picked = pickRoomFields(args);
    // 房间级 Cookie 只从密钥文件读取，API 传入的明文 Cookie 不落 rooms.json
    delete picked.cookie;
    const providerId = String(picked.providerId || '');
    const channelId = String(picked.channelId || '').trim();
    if (!isSupportedProvider(providerId)) throw new Error(`不支持的平台：${providerId || '空'}`);
    if (!channelId) throw new Error('直播间号不能为空');
    if (manager.recorders.some((r) => r.providerId === providerId && String(r.channelId) === channelId)) {
      throw new Error('不可重复添加');
    }
    const room = normalizeRoom({
      ...picked,
      id: crypto.randomUUID(),
      providerId,
      channelId,
      remarks: picked.remarks || '',
      extra: { ...(picked.extra || {}), createTimestamp: Date.now() }
    });
    roomsStore.add(room);
    const resolved = resolveRoomConfig(cfg, withRoomCookie(room));
    const recorder = manager.addRecorder(resolved);
    attachRecorder(recorder);
    if (!resolved.disableAutoCheck) {
      try {
        await manager.startRecord(recorder.id, { ignoreDataLimit: true });
      } catch (e) {
        log('warn', `添加后立即检查失败：${e?.message || e}`);
      }
    }
    scheduleState(200);
    return clientRecorder(manager.getRecorder(room.id) || recorder);
  }

  async function updateRecorder(args) {
    const id = args?.id;
    if (!id) throw new Error('缺少直播间 id');
    const existing = roomsStore.get(id);
    if (!existing) throw new Error('配置不存在');
    const patch = pickRoomFields(args, { allowIdentity: false });
    delete patch.cookie;
    const updated = roomsStore.update(id, patch);
    const resolved = resolveRoomConfig(cfg, withRoomCookie(updated));
    const recorder = manager.getRecorder(id);
    if (recorder && resolved) {
      Object.assign(recorder, omitRuntime(clonePlain(resolved)));
    }
    scheduleState(300);
    return recorder ? clientRecorder(recorder) : clientRecorder({ ...resolved, id, state: 'idle', getChannelURL: () => '' });
  }

  async function removeRecorder(id, removeHistory = false) {
    const recorder = manager.getRecorder(id);
    if (!recorder) return null;
    try {
      if (recorder.recordHandle) await recorder.recordHandle.stop('remove recorder');
    } catch (e) {
      log('warn', `停止录制失败：${e?.message || e}`);
    }
    manager.removeRecorder(recorder);
    roomsStore.remove(id);
    stateMsg.delete(id);
    if (removeHistory) {
      try {
        history.removeRecords(recorder.channelId, recorder.providerId);
      } catch (e) {
        log('error', `删除录制历史失败：${e?.message || e}`);
      }
    }
    scheduleState(200);
    return null;
  }

  async function startRecord(id) {
    const recorder = requireRecorder(id);
    if (!recorder.recordHandle) {
      const reason = startGuardReason(id);
      if (reason) throw new Error(reason);
    }
    await manager.startRecord(id);
    scheduleState(200);
  }

  async function stopRecord(id) {
    requireRecorder(id);
    await manager.stopRecord(id);
    scheduleState(200);
  }

  /** ffmpeg 不支持 cut 指令：停止当前文件后立刻重新检查开播并起新文件，实现“切割分段” */
  async function cutRecord(id) {
    const recorder = requireRecorder(id);
    if (!recorder.recordHandle) return;
    await manager.stopRecord(id);
    await manager.startRecord(id, { ignoreDataLimit: true });
    scheduleState(200);
  }

  async function resolveChannel(url) {
    const input = String(url || '').trim();
    if (!input) return null;
    for (const provider of PROVIDERS) {
      const info = await provider.resolveChannelInfoFromURL(input);
      if (!info) continue;
      return {
        providerId: provider.id,
        channelId: String(info.id),
        owner: info.owner || '',
        uid: info.uid,
        avatar: info.avatar || '',
        title: info.title || ''
      };
    }
    return null;
  }

  async function getStreamUrl(id) {
    const recorder = requireRecorder(id);
    let url = null;
    if (recorder.recordHandle && recorder.providerId === 'DouYin') url = recorder.recordHandle.url;
    if (!url) {
      let formatName;
      let formatPriorities;
      if (recorder.providerId === 'Bilibili') formatName = 'fmp4';
      const stream = await recorder.getStream({ formatName, formatPriorities });
      url = stream?.url;
    }
    if (!url) throw new Error('拿不到直播流地址（可能没在直播）');
    return url;
  }

  function listRecorders(params = {}) {
    let list = manager.recorders.map(clientRecorder);
    if (params.platform) list = list.filter((r) => r.providerId === params.platform);
    if (params.status) list = list.filter((r) => r.state === params.status);
    if (params.name) list = list.filter((r) => String(r.remarks || '').includes(params.name) || String(r.channelId).includes(params.name));
    if (params.autoCheck) list = list.filter((r) => (r.disableAutoCheck ? '2' : '1') === String(params.autoCheck));
    const dir = params.sortDirection === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      const rank = (r) => (r.state === 'recording' ? 0 : 1);
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      return String(a.remarks || a.channelId).localeCompare(String(b.remarks || b.channelId), 'zh-CN') * dir;
    });
    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(1000, Math.max(1, Number(params.pageSize) || 10));
    const start = (page - 1) * pageSize;
    return {
      data: list.slice(start, start + pageSize),
      pagination: { total: list.length, page, pageSize }
    };
  }

  function getRawRoom(id) {
    const room = roomsStore.get(id);
    if (!room) throw new Error('404');
    return room;
  }

  async function reloadConfig() {
    try {
      const nextSecrets = readRecorderSecrets(secretsPath);
      const nextApp = readAppConfig(appConfigPath);
      const nextCfg = applySecretCookies(resolveRecorderConfigFromApp(nextApp), nextSecrets);
      secrets = nextSecrets;
      appConfig = nextApp;
      cfg = nextCfg;
      manager.autoCheckInterval = cfg.checkInterval * 1000;
      manager.maxThreadCount = cfg.maxThreadCount;
      manager.waitTime = cfg.waitTime;
      manager.savePathRule = path.join(cfg.savePath, cfg.nameRule);
      manager.recordRetryImmediately = cfg.recordRetryImmediately;
      manager.providerCheckConfig = buildManagerOptions(cfg).providerCheckConfig;
      for (const recorder of manager.recorders) {
        const raw = roomsStore.get(recorder.id);
        if (!raw) continue;
        const resolved = resolveRoomConfig(cfg, withRoomCookie(raw));
        if (resolved) Object.assign(recorder, omitRuntime(clonePlain(resolved)));
      }
      if (cfg.autoRecord && !manager.isCheckLoopRunning) manager.startCheckLoop();
      if (!cfg.autoRecord && manager.isCheckLoopRunning) manager.stopCheckLoop();
      log('info', `录制配置已热加载（自动录制=${cfg.autoRecord}，保存目录=${cfg.savePath}）`);
      scheduleState(200);
    } catch (e) {
      log('error', `热加载录制配置失败：${e?.message || e}`);
    }
  }

  let configWatcher = null;
  let reloadTimer = null;
  function watchAppConfig() {
    if (!appConfigPath && !secretsPath) return;
    const watched = [];
    const onChange = () => {
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        void reloadConfig();
      }, 300);
      if (typeof reloadTimer.unref === 'function') reloadTimer.unref();
    };
    try {
      if (appConfigPath) {
        fs.watchFile(appConfigPath, { interval: 1500 }, onChange);
        watched.push(appConfigPath);
      }
      // 密钥文件单独变动（手工编辑/迁移）也要触发重载
      if (secretsPath) {
        fs.watchFile(secretsPath, { interval: 1500 }, onChange);
        watched.push(secretsPath);
      }
      configWatcher = () => {
        for (const p of watched) {
          try { fs.unwatchFile(p); } catch { /* ignore */ }
        }
      };
    } catch (e) {
      log('warn', `监听 App 配置失败：${e?.message || e}`);
    }
  }
  watchAppConfig();

  // ---- 录完即合下沉：App 关闭（无新鲜心跳）时由常驻引擎自动合并已结束场次 ----
  // 与主进程 autoMergeCompleted 的分工：心跳新鲜（App 在跑）时引擎不做，交给主进程；心跳过期/不存在/stopped 才由引擎接手。
  const autoMergeStatePath = path.join(dataDir, 'daemon-merge-state.json');
  const daemonMergesPath = path.join(dataDir, 'daemon-merges.jsonl');
  const heartbeatPath = opts.heartbeatPath || path.join(path.dirname(dataDir), 'app-heartbeat.json');
  const AUTO_MERGE_MAX_DONE = 200;
  const AUTO_MERGE_MAX_PER_TICK = 3;
  const AUTO_MERGE_MAX_ATTEMPTS = 3;
  const AUTO_MERGE_ERROR_RETRY_MS = 5 * 60 * 1000;
  const AUTO_MERGE_WINDOW_MS = DEFAULT_WINDOW_MS;
  const AUTO_MERGE_TERMINAL_STATUSES = new Set(['merged', 'exists', 'partial']);
  const AUTO_MERGE_PERSISTED_STATUSES = new Set(['merged', 'exists', 'partial', 'error']);

  let autoMergeState = null;
  const autoMergePending = new Set();
  let autoMergeRunning = false;
  let autoMergeTimer = null;

  function normalizeAutoMergeDone(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [key, val] of Object.entries(raw)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      // 进行中占位（pending）或未知状态：加载时丢弃，下一轮自动重试
      if (!AUTO_MERGE_PERSISTED_STATUSES.has(val.status)) continue;
      const at = Number(val.at);
      if (!Number.isFinite(at)) continue;
      const attemptsNum = Number(val.attempts);
      const attempts = Number.isFinite(attemptsNum) && attemptsNum > 0 ? Math.floor(attemptsNum) : 1;
      const lastAtNum = Number(val.lastAt);
      out[key] = {
        at,
        lastAt: Number.isFinite(lastAtNum) ? lastAtNum : at,
        status: val.status,
        attempts,
        ...(typeof val.output === 'string' ? { output: val.output } : {}),
        ...(typeof val.error === 'string' ? { error: val.error } : {})
      };
    }
    return out;
  }

  /** 懒加载合并状态文件；首次/损坏自动重建为空状态（引擎只看自己 history 的最近 completed 记录 + 24h 窗口，无需 since 基线） */
  function loadAutoMergeState() {
    if (autoMergeState) return autoMergeState;
    let loaded = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(autoMergeStatePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.version === 1) {
        loaded = { version: 1, done: normalizeAutoMergeDone(parsed.done) };
      }
    } catch {
      /* 文件不存在/损坏：按空状态重建 */
    }
    autoMergeState = loaded || { version: 1, done: {} };
    return autoMergeState;
  }

  function saveAutoMergeState() {
    if (!autoMergeState) return;
    const tmp = `${autoMergeStatePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(autoMergeState, null, 2), 'utf8');
      fs.renameSync(tmp, autoMergeStatePath);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      log('warn', `写入引擎自动合并状态失败：${e?.message || e}`);
    }
  }

  /** done 最多保留最近 200 条（按 at 淘汰最旧） */
  function pruneAutoMergeDone(state) {
    const keys = Object.keys(state.done);
    if (keys.length <= AUTO_MERGE_MAX_DONE) return false;
    keys.sort((a, b) => (state.done[a]?.at || 0) - (state.done[b]?.at || 0));
    const remove = keys.length - AUTO_MERGE_MAX_DONE;
    for (let i = 0; i < remove; i++) delete state.done[keys[i]];
    return true;
  }

  async function runDaemonAutoMergeInner() {
    const currentAppConfig = readAppConfig(appConfigPath);
    if (currentAppConfig.autoMergeAfterRecord === false) return { skipped: 'disabled' };
    const outputFolder = typeof currentAppConfig.outputFolder === 'string' ? currentAppConfig.outputFolder.trim() : '';
    if (!outputFolder) return { skipped: 'no-output-folder' };
    const now = Date.now();
    // 心跳新鲜 = App 仍在运行：让主进程 autoMergeCompleted 处理，避免双份合并竞争
    if (isAppHeartbeatFresh(heartbeatPath, { now })) return { skipped: 'app-alive' };
    if (!ffmpegPath) return { skipped: 'no-ffmpeg' };

    const activeRecorders = manager.recorders.filter((r) => r.recordHandle);
    const activeRooms = activeRecorders.map((r) => `${r.providerId}|${String(r.channelId ?? '').trim()}`);
    const activeFiles = activeRecorders
      .map((r) => r.recordHandle?.savePath)
      .filter((p) => typeof p === 'string' && p);
    const sessions = groupCompletedSessions(history.allRecords(), {
      now,
      activeRooms,
      activeFiles,
      delayMs: autoMergeDelayMs,
      windowMs: AUTO_MERGE_WINDOW_MS
    });
    const state = loadAutoMergeState();
    if (!sessions.length) return { skipped: 'no-sessions', total: 0, processed: 0, merged: 0 };

    let processed = 0;
    let merged = 0;
    let dirty = false;

    for (const s of sessions) {
      if (processed >= AUTO_MERGE_MAX_PER_TICK) break;
      if (autoMergePending.has(s.key)) continue;
      const prev = state.done[s.key];
      if (prev) {
        if (AUTO_MERGE_TERMINAL_STATUSES.has(prev.status)) continue;
        if (prev.status === 'error') {
          if ((prev.attempts || 0) >= AUTO_MERGE_MAX_ATTEMPTS) continue;
          if (now - (prev.at || 0) < AUTO_MERGE_ERROR_RETRY_MS) continue;
        }
      }

      const base = genSessionBaseName({
        title: s.title || s.owner || '未命名',
        date: localDateStr(s.startMs),
        startTimestamp: s.startMs
      });
      const outputPath = path.join(outputFolder, `${base}.mp4`);
      const nextAttempts = (prev?.attempts || 0) + 1;
      processed += 1;

      // 输出已存在（含主进程已合并过的）：只记 exists，不重复合并
      if (fs.existsSync(outputPath)) {
        state.done[s.key] = { at: now, lastAt: now, status: 'exists', attempts: nextAttempts, output: outputPath };
        dirty = true;
        continue;
      }

      // 进行中占位：崩溃残留的 pending 在加载时被丢弃，下一轮自动重试
      state.done[s.key] = { at: now, lastAt: now, status: 'pending', attempts: nextAttempts, output: outputPath };
      saveAutoMergeState();
      autoMergePending.add(s.key);
      let res;
      try {
        res = await mergeSessionFiles(s.files, outputPath, {
          ffmpegPath,
          tmpDir: path.join(dataDir, 'merge-tmp'),
          timeoutMs: 30 * 60 * 1000,
          log
        });
      } finally {
        autoMergePending.delete(s.key);
      }
      const finishedAt = Date.now();
      if (res && res.ok) {
        state.done[s.key] = { at: finishedAt, lastAt: finishedAt, status: 'merged', attempts: nextAttempts, output: outputPath };
        merged += 1;
        // 通知主进程同步 mergedSessions/通知：只 append 一行，不重写文件（主进程按行幂等处理）
        try {
          fs.appendFileSync(
            daemonMergesPath,
            JSON.stringify({
              at: finishedAt,
              outputPath,
              filePaths: s.files,
              title: s.title || s.owner || '未命名',
              date: localDateStr(s.startMs),
              roomId: String(s.roomId ?? ''),
              platform: String(s.platform ?? ''),
              liveId: s.liveId || ''
            }) + '\n',
            'utf8'
          );
        } catch (e) {
          log('warn', `写入 daemon-merges.jsonl 失败（合并结果已保留）：${e?.message || e}`);
        }
        log('info', `引擎自动合并完成：${base}.mp4（${s.files.length} 个分段）`);
      } else {
        const errMsg = (res && res.error) || '未知错误';
        state.done[s.key] = { at: finishedAt, lastAt: finishedAt, status: 'error', attempts: nextAttempts, output: outputPath, error: errMsg };
        log('warn', `引擎自动合并失败（第 ${nextAttempts}/${AUTO_MERGE_MAX_ATTEMPTS} 次）：${base}.mp4：${errMsg}`);
      }
      dirty = false;
      saveAutoMergeState();
    }

    if (pruneAutoMergeDone(state)) dirty = true;
    if (dirty) saveAutoMergeState();
    return { total: sessions.length, processed, merged };
  }

  /** 执行一轮引擎侧自动合并（防重入；任何异常只记日志，不抛出）。测试可直接 await 调用。 */
  async function runDaemonAutoMerge() {
    if (autoMergeRunning) return { skipped: 'busy' };
    autoMergeRunning = true;
    try {
      return await runDaemonAutoMergeInner();
    } catch (e) {
      log('warn', `引擎自动合并调度异常：${e?.message || e}`);
      return { skipped: 'error', error: e?.message || String(e) };
    } finally {
      autoMergeRunning = false;
    }
  }

  if (autoMergeTickMs > 0) {
    autoMergeTimer = setInterval(() => { void runDaemonAutoMerge(); }, autoMergeTickMs);
    if (typeof autoMergeTimer.unref === 'function') autoMergeTimer.unref();
  }

  async function shutdown() {
    clearInterval(diskGuardTimer);
    if (autoMergeTimer) clearInterval(autoMergeTimer);
    try { manager.stopCheckLoop(); } catch { /* ignore */ }
    const active = manager.recorders.filter((r) => r.recordHandle);
    await Promise.all(active.map(async (r) => {
      try { await r.recordHandle.stop('engine shutdown'); } catch { /* ignore */ }
    }));
    stateWriter.flushNow(buildSnapshot);
    stateWriter.close();
    if (configWatcher) configWatcher();
    if (reloadTimer) clearTimeout(reloadTimer);
  }

  return {
    manager,
    history,
    roomsStore,
    listRecorders,
    getRawRoom,
    addRecorder,
    updateRecorder,
    removeRecorder,
    startRecord,
    stopRecord,
    cutRecord,
    resolveChannel,
    getStreamUrl,
    reloadConfig,
    runDaemonAutoMerge,
    shutdown,
    ping() {
      // 最小健康信息：不泄露房间/录制计数；详细指标走需要 token 的 /metrics
      return {
        ok: true,
        engine: 'video-merger-recorder',
        version: '1.0.0',
        uptimeMs: Date.now() - startedAt
      };
    },
    getMetrics() {
      const mem = process.memoryUsage();
      return {
        ok: true,
        engine: 'video-merger-recorder',
        version: '1.0.0',
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
        rssMB: Math.round((mem.rss / 1048576) * 10) / 10,
        heapUsedMB: Math.round((mem.heapUsed / 1048576) * 10) / 10,
        eventLoopDelayP99Ms: Math.round((eventLoopHistogram.percentile(99) / 1e6) * 10) / 10,
        rooms: manager.recorders.length,
        recording: manager.recorders.filter((r) => r.recordHandle != null).length,
        backoffRooms: checkFailures.size,
        historyRevision: history.getRevision(),
        historyEpoch: history.getEpoch()
      };
    },
    getSnapshot: buildSnapshot,
    flushState() { stateWriter.flushNow(buildSnapshot); },
    getRecorder(id) {
      const r = manager.getRecorder(id);
      return r ? clientRecorder(r) : null;
    }
  };
}
