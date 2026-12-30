'use strict';
// R2 播放体验证明：转封装进度+ETA、跟录增长文件首帧、单文件 MP4 直play。
// 每条都对应「旧代码下失败」的可观察行为；不变量用例单独标注。
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('./helpers');

const ff = h.findFfmpeg();
const skip = !ff;

describe('R2 播放体验（需要本机 ffmpeg）', () => {
  let mediaTmp;
  let bigFlv;   // 90 秒 720p：转封装要跑一两秒，能观察到中间进度
  let growFlv;  // 12 秒小图：切成 12 块模拟边录边长
  let vodMp4;   // 3 秒 h264/aac faststart mp4

  before(async () => {
    if (skip) return;
    mediaTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-media-'));
    bigFlv = path.join(mediaTmp, 'big.flv');
    // 加噪点让 x264 压不动：~400MB / 60 秒，转封装要跑 ~2 秒，才能观察到中间进度
    // （纯 testsrc 图案只有 3MB，转封装 200ms 就完事，ffmpeg 只发 progress=end）
    await h.runFfmpeg(ff.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30:duration=60',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=60',
      '-vf', 'noise=alls=16:allf=t',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-g', '30',
      '-c:a', 'aac', '-f', 'flv', bigFlv
    ]);
    growFlv = path.join(mediaTmp, 'grow.flv');
    await h.runFfmpeg(ff.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=12',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '10',
      '-c:a', 'aac', '-f', 'flv', growFlv
    ]);
    vodMp4 = path.join(mediaTmp, 'vod.mp4');
    await h.runFfmpeg(ff.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '15',
      '-c:a', 'aac', '-movflags', '+faststart', vodMp4
    ]);
  });

  after(() => {
    if (mediaTmp) fs.rmSync(mediaTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test('转封装带进度与 ETA（旧：无 progress 字段）', { skip }, async () => {
    const d = await h.startDashboard({ ffmpeg: ff, files: [{ name: h.sessionFileName(0, '.flv'), content: fs.readFileSync(bigFlv) }] });
    try {
      const id = JSON.parse((await d.api('/api/videos')).body).list[0].id;
      await d.api(`/api/videos/${id}/play`); // 触发转封装
      let sawProgress = null;
      let sawMid = false;
      let sawEta = false;
      let ready = false;
      const t0 = Date.now();
      while (Date.now() - t0 < 60000) {
        const r = JSON.parse((await d.api(`/api/videos/${id}/play`)).body);
        if (r.ready) { ready = true; break; }
        const pg = r.job && r.job.progress;
        if (pg) {
          sawProgress = pg;
          if (pg.percent > 0 && pg.percent < 100) sawMid = true;
          if (pg.etaSec != null && Number.isFinite(pg.etaSec)) sawEta = true;
        }
        await h.sleep(100);
      }
      assert.ok(ready, '60 秒内应转封装完成');
      assert.ok(sawProgress, '应观察到 job.progress');
      assert.ok(Math.abs(sawProgress.totalSec - 60) < 3, `totalSec 应≈60，实际 ${sawProgress.totalSec}`);
      assert.ok(sawMid, '应观察到中间进度 0<percent<100（只在完成时写进度不算数）');
      assert.ok(sawEta, '应观察到有限的 etaSec');
    } finally {
      await d.stop();
    }
  });

  test('增长文件跟录首帧 <3.5s（旧：分析满 5 秒才出画面）', { skip }, async () => {
    const full = fs.readFileSync(growFlv);
    const chunks = 12;
    const size = Math.ceil(full.length / chunks);
    const d = await h.startDashboard({ ffmpeg: ff, files: [{ name: h.sessionFileName(0, '.flv'), content: full.subarray(0, size) }] });
    let timer = null;
    let appended = 1;
    try {
      const id = JSON.parse((await d.api('/api/videos')).body).list[0].id;
      const filePath = d.files[0].path;
      const t0 = Date.now();
      const f = await d.api(`/api/videos/${id}/follow`, { method: 'POST', body: {} });
      assert.strictEqual(f.status, 200);
      // 模拟实时录制：每秒追加 1/12
      timer = setInterval(() => {
        if (appended >= chunks) { clearInterval(timer); timer = null; return; }
        fs.appendFileSync(filePath, full.subarray(appended * size, (appended + 1) * size));
        appended++;
      }, 1000);
      await h.waitFor(async () => {
        const m = await d.api(`/media/hls/follow-${id}/index.m3u8`);
        return m.status === 200 && m.body.toString().includes('#EXTM3U');
      }, 12000, 200);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 3500, `首帧应 <3.5s，实际 ${elapsed}ms`);
    } finally {
      if (timer) clearInterval(timer);
      await d.stop();
    }
  });

  test('单文件 MP4 直接播（旧：排队整场重转）', { skip }, async () => {
    const d = await h.startDashboard({ ffmpeg: ff, files: [{ name: h.sessionFileName(0, '.mp4'), content: fs.readFileSync(vodMp4) }] });
    try {
      const id = JSON.parse((await d.api('/api/videos')).body).list[0].id;
      const r = JSON.parse((await d.api(`/api/videos/${id}/play`)).body);
      assert.strictEqual(r.ready, true, `应直接就绪，实际 ${JSON.stringify(r).slice(0, 200)}`);
      assert.ok(r.url.includes('/media/raw/'), `url 应指向原始文件，实际 ${r.url}`);
      assert.strictEqual(r.direct, true);
      const mp4 = await d.api(`/media/mp4/${id}`);
      assert.strictEqual(mp4.status, 202, '不应产生转封装成品');
      const raw = await d.api(r.url, { headers: { Range: 'bytes=0-99' } });
      assert.strictEqual(raw.status, 206, '直play 地址应支持 Range');
    } finally {
      await d.stop();
    }
  });

  test('不变量：flv 场次仍走转封装', { skip }, async () => {
    const d = await h.startDashboard({ ffmpeg: ff, files: [{ name: h.sessionFileName(0, '.flv'), content: fs.readFileSync(growFlv) }] });
    try {
      const id = JSON.parse((await d.api('/api/videos')).body).list[0].id;
      const r = JSON.parse((await d.api(`/api/videos/${id}/play`)).body);
      assert.strictEqual(r.ready, false);
      assert.ok(r.job && ['queued', 'running', 'done', 'error'].includes(r.job.status));
    } finally {
      await d.stop();
    }
  });
});