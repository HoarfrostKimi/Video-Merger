'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readJson, writeJson } = require('./util');

const ROOT = path.join(__dirname, '..');
// 测试/多实例 seam：可用环境变量指向另一份配置；不设置时行为与原来完全一致
const CONFIG_PATH = process.env.LAN_DASHBOARD_CONFIG || path.join(ROOT, 'config.json');
// 默认配置不绑定具体用户名；Windows 上优先用 APPDATA，其他系统退回用户目录。
const APP_DATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');

const DEFAULTS = {
  port: 8080,
  host: '0.0.0.0',
  // 访问口令：留空 = 局域网内免登录；填了则手机端需要输入一次
  auth: { token: '' },
  blt: {
    base: 'http://127.0.0.1:18010',
    appConfigPath: path.join(APP_DATA, 'biliLive-tools', 'appConfig.json'),
    timeoutMs: 20000
  },
  // 录制文件根目录（biliLive-tools 的 {platform}/{owner}/... 结构）
  recordRoots: ['D:\\抖音', 'D:\\Bilibili'],
  // 合并成品目录（视频合并 App 的输出目录）
  mergedDir: 'D:\\抖音\\合并完成视频',
  // 同一主播两段录制之间间隔小于这个毫秒数、且标题一致，就算同一场直播（断流重连的碎片会并成一场）
  sessionGapMs: 30 * 60 * 1000,
  merger: {
    base: 'http://127.0.0.1:9820',
    configPaths: [
      path.join(APP_DATA, 'video-merger', 'config.json')
    ]
  },
  // 合并面板的同源反代（免登录用），端口需与主服务不同
  mergerProxy: { enabled: true, port: 8081 },
  cacheDir: path.join(ROOT, 'cache'),
  scanIntervalMs: 20000,
  // 静默（没有活跃录制）时录像库后台扫描的最小间隔：降低空转时的磁盘 I/O；有录制时仍按 scanIntervalMs
  idleScanIntervalMs: 60000,
  // 录像库目录/文件元数据缓存兜底有效期：目录 mtime 未变时复用缓存，超过该时长强制重新 stat 一次
  indexMaxAgeMs: 5 * 60 * 1000,
  // 用 fs.watch 监听 owner 目录，让原地改文件（不改目录 mtime）也能让缓存失效；不可用时自动退回 mtime+TTL
  indexWatch: true,
  historyIntervalMs: 120000,
  // copyOnly=true：直播/跟录一律 -c copy 转封装，不重编码（重编码太吃 CPU，也慢）
  // transcodeFallback=true 时，copy 起流失败才会退回 libx264 重编码（默认关）
  hls: { idleTimeoutMs: 90000, listSize: 12, segmentSeconds: 3, copyOnly: true, transcodeFallback: false, maxSessions: 12 },
  // 转封装 MP4 缓存上限，超出后按最旧优先清理（0 = 不清理）
  cache: { mp4MaxBytes: 20 * 1024 * 1024 * 1024 },
  // 同时允许的转封装任务数
  remuxConcurrency: 2
};

function mergeDeep(base, extra) {
  if (!extra || typeof extra !== 'object') return base;
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = mergeDeep(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

let cfg = null;
function get() {
  if (cfg) return cfg;
  if (!fs.existsSync(CONFIG_PATH)) {
    cfg = JSON.parse(JSON.stringify(DEFAULTS));
    try {
      writeJson(CONFIG_PATH, cfg);
    } catch (e) {
      /* 只读目录也不影响运行 */
    }
    return cfg;
  }
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (e) {
    console.error(`[lan-dashboard] 读取配置文件失败（${CONFIG_PATH}）：${e.message}，本次使用默认配置`);
    cfg = JSON.parse(JSON.stringify(DEFAULTS));
    return cfg;
  }
  try {
    const user = JSON.parse(raw);
    if (!user || typeof user !== 'object' || Array.isArray(user)) throw new Error('配置必须是 JSON 对象');
    cfg = mergeDeep(DEFAULTS, user);
  } catch (e) {
    // 不能把损坏的配置静默覆盖成默认值：先原样备份，再继续用默认配置运行。
    const backup = `${CONFIG_PATH}.corrupt-${Date.now()}.bak`;
    try {
      fs.writeFileSync(backup, raw, 'utf8');
      console.error(`[lan-dashboard] 配置文件解析失败（${e.message}），已备份到 ${backup}，本次使用默认配置`);
    } catch (e2) {
      console.error(`[lan-dashboard] 配置文件解析失败（${e.message}），且备份失败：${e2.message}`);
    }
    cfg = JSON.parse(JSON.stringify(DEFAULTS));
    try {
      writeJson(CONFIG_PATH, cfg);
    } catch (e2) {
      /* 只读目录也不影响运行 */
    }
  }
  return cfg;
}

function reload() {
  cfg = null;
  appCfgCache = { at: 0, data: null };
  mergerCfgCache = { at: 0, data: null };
  return get();
}

// ---- biliLive-tools appConfig（动态读取，passKey 可能变） ----
let appCfgCache = { at: 0, data: null };
function bltAppConfig(force = false) {
  const now = Date.now();
  if (!force && appCfgCache.data && now - appCfgCache.at < 30000) return appCfgCache.data;
  const data = readJson(get().blt.appConfigPath, {}) || {};
  appCfgCache = { at: now, data };
  return data;
}

function passKey() {
  // 内置录制引擎的访问 token 由主进程写在运行时配置里；没有时回落到旧 biliLive-tools 配置（兼容旧测试/旧运行配置）
  const rt = get();
  const tok = rt && rt.blt && typeof rt.blt.token === 'string' ? rt.blt.token : '';
  if (tok) return tok;
  const k = bltAppConfig().passKey;
  return typeof k === 'string' ? k : '';
}

function ffmpegPath() {
  const c = get();
  if (typeof c.ffmpegPath === 'string' && c.ffmpegPath && fs.existsSync(c.ffmpegPath)) return c.ffmpegPath;
  const fromApp = bltAppConfig().ffmpegPath;
  if (fromApp && fs.existsSync(fromApp)) return fromApp;
  const guess = path.join(path.dirname(c.blt.appConfigPath), '..', 'Local', 'Programs', 'biliLive-tools', 'resources', 'app.asar.unpacked', 'resources', 'bin', 'ffmpeg.exe');
  if (fs.existsSync(guess)) return guess;
  return 'ffmpeg';
}

function ffprobePath() {
  const c = get();
  if (typeof c.ffprobePath === 'string' && c.ffprobePath && fs.existsSync(c.ffprobePath)) return c.ffprobePath;
  const fromApp = bltAppConfig().ffprobePath;
  if (fromApp && fs.existsSync(fromApp)) return fromApp;
  const guess = path.join(path.dirname(get().blt.appConfigPath), '..', 'Local', 'Programs', 'biliLive-tools', 'resources', 'app.asar.unpacked', 'resources', 'bin', 'ffprobe.exe');
  if (fs.existsSync(guess)) return guess;
  return 'ffprobe';
}

// ---- 视频合并 App 配置（只读，用于拿端口与口令） ----
// 30s 缓存对齐 bltAppConfig：反代每个请求都要读它，不能每次都同步读盘
let mergerCfgCache = { at: 0, data: null };
function mergerConfig(force = false) {
  const now = Date.now();
  if (!force && mergerCfgCache.data && now - mergerCfgCache.at < 30000) return mergerCfgCache.data;
  const c = get();
  let data = null;
  for (const p of c.merger.configPaths) {
    const j = readJson(p, null);
    if (j) {
      data = {
        base: j.controlPort ? `http://127.0.0.1:${j.controlPort}` : c.merger.base,
        token: j.controlPassword || '',
        inputFolders: [j.inputFolder, j.inputFolder2].filter(Boolean),
        outputFolder: j.outputFolder || c.mergedDir,
        source: p
      };
      break;
    }
  }
  if (!data) data = { base: c.merger.base, token: '', inputFolders: [], outputFolder: c.mergedDir, source: null };
  mergerCfgCache = { at: now, data };
  return data;
}

module.exports = { get, reload, ROOT, CONFIG_PATH, bltAppConfig, passKey, ffmpegPath, ffprobePath, mergerConfig };
