'use strict';
// P1 回归证明：去重、请求路径延迟、limit 钳制、HLS 上限、优雅退出（孤儿 ffmpeg 清理）。
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const h = require('./helpers');

describe('P1 上游去重与请求路径', () => {
  let d;
  before(async () => {
    d = await h.startDashboard({ listDelayMs: 150, historyDelayMs: 2000, historyIntervalMs: 1 });
    await h.sleep(2500); // 等启动时的强制历史刷新结束
  });
  after(async () => { await d?.stop(); });

  test('并发 force 轮询共享 in-flight（旧：8 个请求全打到上游）', async () => {
    d.engineState.counts.list = 0;
    const rs = await Promise.all(Array.from({ length: 8 }, () => d.api('/api/rooms?force=1')));
    for (const r of rs) assert.strictEqual(r.status, 200);
    assert.ok(d.engineState.counts.list <= 2, `上游 list 调用应 ≤2（含后台循环），实际 ${d.engineState.counts.list}`);
  });

  test('历史刷新不再由 /api/videos 请求买单（旧：TTL 过期时请求要等 2 秒）', async () => {
    const times = [];
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      const r = await d.api('/api/videos');
      assert.strictEqual(r.status, 200);
      times.push(Date.now() - t0);
    }
    times.sort((a, b) => a - b);
    assert.ok(times[1] < 1200, `中位耗时应 <1200ms，实际 ${times.join(',')}`);
  });

  test('不变量：/api/overview 结构与磁盘信息正常', async () => {
    const r = await d.api('/api/overview');
    assert.strictEqual(r.status, 200);
    const j = JSON.parse(r.body.toString());
    assert.strictEqual(j.rooms.total, 1);
    assert.ok(j.disk === null || typeof j.disk.total === 'number');
    assert.ok(j.library && typeof j.library.sessions === 'number');
  });
});

describe('P1 limit 钳制', () => {
  let d;
  before(async () => { d = await h.startDashboard({ fileCount: 1001 }); });
  after(async () => { await d?.stop(); });

  test('limit=1e9 被钳到 1000（旧：全量 1001）', async () => {
    const r = await d.api('/api/videos?limit=1000000000');
    assert.strictEqual(r.status, 200);
    const j = JSON.parse(r.body.toString());
    assert.strictEqual(j.list.length, 1000);
  });

  test('limit=abc 回退默认 400（旧：NaN 导致全量）', async () => {
    const r = await d.api('/api/videos?limit=abc');
    const j = JSON.parse(r.body.toString());
    assert.strictEqual(j.list.length, 400);
  });

  test('不变量：大响应 gzip 可正常解压', async () => {
    const r = await d.api('/api/videos?limit=5', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers['content-encoding'], 'gzip');
    const j = JSON.parse(zlib.gunzipSync(r.body).toString());
    assert.strictEqual(j.list.length, 5);
  });
});

describe('P1 HLS 上限与优雅退出（需要本机 ffmpeg）', () => {
  const ff = h.findFfmpeg();
  const skip = !ff;
  let d;
  let flvTmp;
  let ffmpegPids = [];

  before(async () => {
    if (skip) return;
    flvTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-flv-'));
    const flv = path.join(flvTmp, 'src.flv');
    await h.runFfmpeg(ff.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=12',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '10', '-c:a', 'aac', '-f', 'flv', flv
    ]);
    const content = fs.readFileSync(flv);
    const files = Array.from({ length: 5 }, (_, i) => ({ name: h.sessionFileName(i, '.flv'), content }));
    // 显式把会话上限钳到 4，第 5 路应 429（默认上限已提高到 12，不能再靠默认值）
    d = await h.startDashboard({ ffmpeg: ff, files, hls: { maxSessions: 4 } });
  });

  after(async () => {
    for (const pid of ffmpegPids) {
      if (h.pidAlive(pid)) { try { process.kill(pid); } catch (e) { /* ignore */ } }
    }
    await d?.stop();
    if (flvTmp) fs.rmSync(flvTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test('HLS 会话数上限：第 5 路被拒（旧：无限开 ffmpeg）', { skip }, async () => {
    const r = await d.api('/api/videos');
    const ids = JSON.parse(r.body.toString()).list.map((s) => s.id);
    assert.strictEqual(ids.length, 5);
    for (let i = 0; i < 4; i++) {
      const ok = await d.api(`/api/videos/${ids[i]}/follow`, { method: 'POST', body: {} });
      assert.strictEqual(ok.status, 200, `第 ${i + 1} 路应 200：${ok.body}`);
    }
    const fifth = await d.api(`/api/videos/${ids[4]}/follow`, { method: 'POST', body: {} });
    assert.strictEqual(fifth.status, 429, `第 5 路应 429，实际 ${fifth.status}`);
  });

  test('跟录冒烟：tailPump 喂流并产出 m3u8', { skip }, async () => {
    const r = await d.api('/api/videos');
    const first = JSON.parse(r.body.toString()).list.find((s) => s.id);
    const key = `follow-${first.id}`;
    await h.waitFor(async () => {
      const m = await d.api(`/media/hls/${key}/index.m3u8`);
      return m.status === 200 && m.body.toString().includes('#EXTM3U');
    }, 15000, 500);
  });

  test('优雅退出：IPC shutdown 后进程退出且无孤儿 ffmpeg（旧：不响应、留孤儿）', { skip }, async () => {
    await h.sleep(2000); // 让 ffmpeg 全部就位
    ffmpegPids = await h.ffmpegChildren(d.proc.pid);
    assert.ok(ffmpegPids.length >= 1, `应至少有 1 个 ffmpeg 子进程，实际 ${ffmpegPids.length}`);
    d.proc.send('shutdown');
    await h.waitFor(async () => d.proc.exitCode !== null, 8000, 200);
    await h.waitFor(async () => ffmpegPids.every((p) => !h.pidAlive(p)), 5000, 200);
  });
});