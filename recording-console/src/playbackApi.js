'use strict';
// playbackApi.js - 录像回放的分段秒开清单、缓存占用统计与一键清理、单帧截图导出。
// 纯本地回环服务内部使用：不触碰录制原片目录，只操作 cacheDir 下的预览缓存。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const CONTAINER_BY_EXT = {
  '.flv': 'flv',
  '.ts': 'mpegts',
  '.mp4': 'mp4',
  '.m4s': 'mp4',
  '.mkv': 'mkv',
};

function containerOf(file) {
  const ext = path.extname(String(file && (file.path || file.name) || '')).toLowerCase();
  return CONTAINER_BY_EXT[ext] || 'flv';
}

function mapLimit(list, limit, fn) {
  if (!Array.isArray(list) || !list.length) return Promise.resolve([]);
  const out = new Array(list.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < list.length) {
      const i = cursor++;
      try {
        out[i] = await fn(list[i], i);
      } catch (e) {
        out[i] = null;
      }
    }
  };
  return Promise.all(Array.from({ length: Math.min(limit, list.length) }, run)).then(() => out);
}

/**
 * 生成按段直连播放清单：播放器逐段请求 /media/raw/:id?file=N（已支持 Range），
 * 不必等整场 ffmpeg 转封装完成，也不额外占 GB 级预览缓存。
 * 每段时长来自 probe（按 size:mtime 缓存），探测失败时给 null，由播放器按实际时长校正。
 */
async function buildSegmentPlaylist(session, probeFn, { probeConcurrency = 6 } = {}) {
  const files = (session && Array.isArray(session.files) ? session.files : []).filter((f) => f && f.path);
  if (!files.length) return null;
  const infos = await mapLimit(files, probeConcurrency, (f) => probeFn(f.path));
  let totalSec = 0;
  let durationKnown = true;
  const segments = files.map((f, index) => {
    const info = infos[index];
    const durationSec = info && Number.isFinite(info.duration) && info.duration > 0
      ? Math.round(info.duration * 10) / 10
      : null;
    return {
      index,
      name: f.name,
      url: `/media/raw/${encodeURIComponent(session.id)}?file=${index}`,
      container: containerOf(f),
      size: typeof f.size === 'number' ? f.size : 0,
      startMs: f.startMs || session.startMs || f.mtimeMs || null,
      durationSec,
    };
  });
  // 断流重连产生的极短碎片（常见 0.1~0.3 秒 / 一两百 KB）会让 MSE 初始化失败（DEMUXER_ERROR_COULD_NOT_OPEN），
  // 从播放清单剔除；若整个场次全是短段（很短的录制），则保留原清单保证还能播。
  const isTinyFragment = (s) => s.durationSec != null && s.durationSec < 1 && s.size < 512 * 1024;
  const playable = segments.filter((s) => !isTinyFragment(s));
  const kept = playable.length > 0 ? playable : segments;
  for (const s of kept) {
    if (s.durationSec == null) durationKnown = false;
    else totalSec += s.durationSec;
  }
  return {
    mode: 'segments',
    id: session.id,
    totalSec: durationKnown ? Math.round(totalSec * 10) / 10 : null,
    durationKnown,
    segments: kept,
  };
}

async function dirUsage(dir) {
  let bytes = 0;
  let count = 0;
  try {
    const names = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const ent of names) {
      try {
        if (ent.isDirectory()) {
          const sub = await dirUsage(path.join(dir, ent.name));
          bytes += sub.bytes;
          count += sub.count;
        } else if (ent.isFile()) {
          const st = await fs.promises.stat(path.join(dir, ent.name));
          bytes += st.size;
          count += 1;
        }
      } catch (e) { /* 文件可能刚被清理 */ }
    }
  } catch (e) { /* 目录不存在按空计 */ }
  return { bytes, count };
}

/** 预览缓存占用（mp4 转封装成品 / 缩略图 / 临时 HLS 分片），不含录制原片。 */
async function describeCache(cacheDir, settings) {
  const [mp4, thumbs, hls] = await Promise.all([
    dirUsage(path.join(cacheDir, 'mp4')),
    dirUsage(path.join(cacheDir, 'thumbs')),
    dirUsage(path.join(cacheDir, 'hls')),
  ]);
  return {
    cacheDir,
    settings,
    usage: {
      mp4,
      thumbs,
      hls,
      totalBytes: mp4.bytes + thumbs.bytes + hls.bytes,
    },
  };
}

const RECENT_GRACE_MS = 60 * 1000;

/**
 * 一键清理预览缓存：只删可再生的缓存文件，跳过正在被转封装引用的文件与最近 60 秒写入的文件。
 * scope: 'mp4' | 'thumbs' | 'hls' | 'all'
 */
async function clearCache(cacheDir, scope, { activeRemuxIds = [], now = Date.now() } = {}) {
  const target = ['mp4', 'thumbs', 'hls', 'all'].includes(scope) ? scope : 'all';
  const scopes = target === 'all' ? ['mp4', 'thumbs', 'hls'] : [target];
  const active = new Set(Array.isArray(activeRemuxIds) ? activeRemuxIds : []);
  let removedBytes = 0;
  let removedCount = 0;

  const removeFile = async (full) => {
    try {
      const st = await fs.promises.stat(full);
      if (!st.isFile()) return;
      if (now - st.mtimeMs < RECENT_GRACE_MS) return;
      await fs.promises.unlink(full);
      removedBytes += st.size;
      removedCount += 1;
    } catch (e) { /* 占用/权限问题跳过，不影响其余文件 */ }
  };

  for (const name of scopes) {
    const dir = path.join(cacheDir, name);
    let names = [];
    try {
      names = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const ent of names) {
      const full = path.join(dir, ent.name);
      if (name === 'hls' && ent.isDirectory()) {
        // 活跃 HLS 会话目录由自己的空闲回收处理，这里只收已停掉的残留目录
        for (const child of await fs.promises.readdir(full).catch(() => [])) {
          await removeFile(path.join(full, child));
        }
        await fs.promises.rmdir(full).catch(() => {});
        continue;
      }
      if (!ent.isFile()) continue;
      if (name === 'mp4') {
        // 正在转封装的场次文件（临时文件、归一化中间产物、对应 meta）不动
        let belongsActive = false;
        for (const id of active) {
          if (id && (ent.name.startsWith(`${id}.`) || ent.name.startsWith(`${id}-`))) {
            belongsActive = true;
            break;
          }
        }
        if (belongsActive) continue;
      }
      await removeFile(full);
    }
  }
  return { removedBytes, removedCount, scope: target };
}

/** 从指定分段的指定时间截一帧 JPG（下载用），输出走临时文件 + 原子改名避免半截图。 */
function captureFrame({ ffmpegPath, file, atSec, out }) {
  return new Promise((resolve) => {
    const sec = Number.isFinite(Number(atSec)) && Number(atSec) > 0 ? Number(atSec) : 0;
    const tmp = `${out}.${process.pid}.${Date.now()}.tmp.jpg`;
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(sec), '-i', file,
      '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '4', tmp];
    let proc;
    try {
      proc = spawn(ffmpegPath, args, { windowsHide: true });
    } catch (e) {
      return resolve(e.message);
    }
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 4000) stderr = stderr.slice(-4000); });
    proc.on('error', (e) => resolve(e.message));
    proc.on('close', (code) => {
      if (code !== 0) {
        fs.promises.unlink(tmp).catch(() => {});
        return resolve(stderr.trim() || `ffmpeg 退出码 ${code}`);
      }
      try {
        fs.renameSync(tmp, out);
        resolve(null);
      } catch (e) {
        fs.promises.unlink(tmp).catch(() => {});
        resolve(e.message);
      }
    });
  });
}

module.exports = {
  buildSegmentPlaylist,
  describeCache,
  clearCache,
  captureFrame,
  containerOf,
};
