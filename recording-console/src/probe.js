'use strict';
// 统一的媒体探测工具（零 npm 依赖）。
// 打包/运行时环境往往只有 ffmpeg（@ffmpeg-installer 不带 ffprobe），
// 所以这里把「有 ffprobe 用 ffprobe、没有或失败时回退 ffmpeg -i」收口到一处，
// 让 src/media.js 的 probe() 与 server.js 的分辨率探测共用同一套逻辑。
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const DEFAULT_FILE_TIMEOUT_MS = 20000;
const DEFAULT_URL_TIMEOUT_MS = 15000;
const DEFAULT_RESOLUTION_TIMEOUT_MS = 10000;
const MAX_BUFFER = 4 * 1024 * 1024;

function errorResult() {
  return { ok: false, hasVideo: false, vcodec: null, acodec: null, width: null, height: null, duration: null };
}

// 在 PATH 里找裸命令名对应的真实可执行文件（Windows 按 PATHEXT 补扩展名）
function resolveOnPath(name) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return null;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? ['', ...String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        const full = path.join(dir, name + ext);
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch (e) {
        /* 某个 PATH 目录不可读就跳过 */
      }
    }
  }
  return null;
}

// ffprobe 是否可用：显式路径看文件是否存在；裸命令名（'ffprobe'）查 PATH
function isFfprobeAvailable(bin) {
  if (typeof bin !== 'string') return false;
  const b = bin.trim();
  if (!b) return false;
  if (b.includes('/') || b.includes('\\')) {
    try {
      return fs.existsSync(b) && fs.statSync(b).isFile();
    } catch (e) {
      return false;
    }
  }
  return !!resolveOnPath(b);
}

// 执行外部命令：永不 reject、永不抛同步异常（参数非法/ENOENT/超时都收进 err）
function execBin(bin, args, { timeout = DEFAULT_FILE_TIMEOUT_MS, maxBuffer = MAX_BUFFER } = {}) {
  return new Promise((resolve) => {
    if (typeof bin !== 'string' || !bin) return resolve({ err: new Error('未配置可执行文件路径'), stdout: '', stderr: '' });
    try {
      execFile(bin, args, { timeout, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
        resolve({ err: err || null, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    } catch (e) {
      resolve({ err: e, stdout: '', stderr: '' });
    }
  });
}

function extractVideoLine(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    if (/Stream #0:\d+/.test(line) && /\bVideo:/.test(line)) return line;
  }
  return '';
}

// 从 ffmpeg -i 的 Video 流那一行里取 WxH：
// 先去掉 (...) 里的编码器 tag（如 0x31637661）和 [...] 里的 SAR/DAR，避免被误当成分辨率
function parseResolutionLine(line) {
  if (!line) return null;
  const cleaned = line.replace(/\([^)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ');
  const m = cleaned.match(/(?<![0-9A-Za-z])(\d{2,5})x(\d{2,5})(?![0-9A-Za-z])/);
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (!(width > 0 && height > 0)) return null;
  return { width, height };
}

// 解析 `ffmpeg -hide_banner -i <target>` 的 stderr：以是否含 Input #0 判断成败
// （ffmpeg -i 不带输出时退出码本来就是非 0，不能拿退出码当失败）
function parseFfmpegInfo(stderr) {
  const text = String(stderr || '');
  if (!/Input #0/.test(text)) return null;
  const dm = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : null;
  const videoLine = extractVideoLine(text);
  const vc = videoLine ? videoLine.match(/\bVideo:\s*([a-zA-Z0-9_]+)/) : null;
  const am = text.match(/Stream #0:\d+[^\n]*:\s*Audio:\s*([a-zA-Z0-9_]+)/);
  const res = parseResolutionLine(videoLine);
  return {
    ok: true,
    hasVideo: !!videoLine,
    vcodec: vc ? vc[1] : null,
    acodec: am ? am[1] : null,
    width: res ? res.width : null,
    height: res ? res.height : null,
    duration: Number.isFinite(duration) ? duration : null
  };
}

function parseResolutionFromFfmpeg(stderr) {
  const text = String(stderr || '');
  if (!/Input #0/.test(text)) return null;
  return parseResolutionLine(extractVideoLine(text));
}

async function probeWithFfprobe(target, { ffprobePath, isUrl, timeoutMs }) {
  const args = ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height:format=duration', '-of', 'json'];
  if (isUrl) args.unshift('-rw_timeout', '8000');
  args.push(target);
  const { err, stdout } = await execBin(ffprobePath, args, { timeout: timeoutMs });
  if (err || !stdout) return null;
  let j;
  try {
    j = JSON.parse(stdout);
  } catch (e) {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const streams = Array.isArray(j.streams) ? j.streams : [];
  const v = streams.find((s) => s && s.codec_type === 'video');
  const a = streams.find((s) => s && s.codec_type === 'audio');
  const dur = j.format && j.format.duration != null ? Number(j.format.duration) : null;
  return {
    ok: true,
    hasVideo: !!v,
    vcodec: v ? v.codec_name : null,
    acodec: a ? a.codec_name : null,
    width: v ? v.width : null,
    height: v ? v.height : null,
    duration: Number.isFinite(dur) ? dur : null
  };
}

async function probeWithFfmpeg(target, { ffmpegPath, isUrl, timeoutMs }) {
  const args = ['-hide_banner'];
  if (isUrl) args.push('-rw_timeout', '8000000');
  args.push('-i', target);
  const { stderr } = await execBin(ffmpegPath, args, { timeout: timeoutMs });
  return parseFfmpegInfo(stderr) || errorResult();
}

// 媒体信息探测：ffprobe 可用时走 ffprobe JSON，否则（或 ffprobe 出错/输出不合法时）回退 ffmpeg -i
async function probeMedia(target, { isUrl = false, ffprobePath, ffmpegPath, timeoutMs } = {}) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : isUrl ? DEFAULT_URL_TIMEOUT_MS : DEFAULT_FILE_TIMEOUT_MS;
  const probeBin = ffprobePath === undefined ? 'ffprobe' : ffprobePath;
  const mediaBin = ffmpegPath === undefined ? 'ffmpeg' : ffmpegPath;
  if (isFfprobeAvailable(probeBin)) {
    const r = await probeWithFfprobe(target, { ffprobePath: probeBin, isUrl, timeoutMs: timeout });
    if (r) return r;
  }
  return probeWithFfmpeg(target, { ffmpegPath: mediaBin, isUrl, timeoutMs: timeout });
}

async function probeResolutionWithFfprobe(target, { ffprobePath, timeoutMs }) {
  const { err, stdout } = await execBin(ffprobePath, [
    '-v', 'error',
    '-probesize', '500000',
    '-analyzeduration', '1000000',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'json',
    target
  ], { timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  if (err || !stdout) return { ok: false, res: null };
  let j;
  try {
    j = JSON.parse(stdout);
  } catch (e) {
    return { ok: false, res: null };
  }
  const st = j && Array.isArray(j.streams) ? j.streams[0] : null;
  const width = st ? Number(st.width) : 0;
  const height = st ? Number(st.height) : 0;
  if (width > 0 && height > 0) return { ok: true, res: { width, height } };
  return { ok: true, res: null };
}

async function probeResolutionWithFfmpeg(target, { ffmpegPath, timeoutMs }) {
  const { stderr } = await execBin(ffmpegPath, ['-hide_banner', '-i', target], { timeout: timeoutMs });
  return parseResolutionFromFfmpeg(stderr);
}

// 只要宽高（视频库「是否为原画」判定用）：ffprobe 可用时沿用原参数，否则回退 ffmpeg -i 解析
// 返回 { width, height } 或 null，永不抛异常
async function probeResolution(target, { ffprobePath, ffmpegPath, timeoutMs } = {}) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_RESOLUTION_TIMEOUT_MS;
  const probeBin = ffprobePath === undefined ? 'ffprobe' : ffprobePath;
  const mediaBin = ffmpegPath === undefined ? 'ffmpeg' : ffmpegPath;
  if (isFfprobeAvailable(probeBin)) {
    const r = await probeResolutionWithFfprobe(target, { ffprobePath: probeBin, timeoutMs: timeout });
    if (r.ok) return r.res;
  }
  return probeResolutionWithFfmpeg(target, { ffmpegPath: mediaBin, timeoutMs: timeout });
}

module.exports = {
  isFfprobeAvailable,
  probeMedia,
  probeResolution,
  parseFfmpegInfo,
  parseResolutionFromFfmpeg
};
