'use strict';
// R3 证明：flv+ts 混合场次转封装后时间轴必须正常。
// 旧代码 concat _stream copy 跨时间基（flv 毫秒 / ts 90kHz）会把视频 PTS 算飞，
// 成品 moov 时长变成几百小时，手机播放卡死/黑屏/没法拖。
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const h = require('./helpers');

const ff = h.findFfmpeg();
const skip = !ff;

function probeDuration(ffprobe, file) {
  return new Promise((resolve, reject) => {
    execFile(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'json', file], { timeout: 30000 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(JSON.parse(stdout).streams || []);
    });
  });
}

describe('R3 混合容器转封装时间轴（需要本机 ffmpeg）', () => {
  let mediaTmp, flv, ts;
  before(async () => {
    if (skip) return;
    mediaTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-mix-'));
    flv = path.join(mediaTmp, 'a.flv');
    ts = path.join(mediaTmp, 'b.ts');
    const common = ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '10', '-c:a', 'aac'];
    await h.runFfmpeg(ff.ffmpeg, [...common, '-f', 'flv', flv]);
    await h.runFfmpeg(ff.ffmpeg, [...common, '-f', 'mpegts', ts]);
  });
  after(() => {
    if (mediaTmp) fs.rmSync(mediaTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test('flv+ts 混合场次成品时长≈12s（旧：视频时间轴算飞）', { skip }, async () => {
    const d = await h.startDashboard({
      ffmpeg: ff,
      files: [
        { name: '2026-11-01 12-00-00-000 混合.flv', content: fs.readFileSync(flv) },
        { name: '2026-11-01 12-10-00-000 混合.ts', content: fs.readFileSync(ts) }
      ]
    });
    try {
      const list = JSON.parse((await d.api('/api/videos')).body).list;
      assert.strictEqual(list.length, 1, `两个文件应归为一场，实际 ${list.length}`);
      const id = list[0].id;
      assert.strictEqual(list[0].fileCount, 2);
      let ready = false;
      const t0 = Date.now();
      while (Date.now() - t0 < 60000) {
        const r = JSON.parse((await d.api(`/api/videos/${id}/play`)).body);
        if (r.ready) { ready = true; break; }
        if (r.job && r.job.status === 'error') assert.fail('转封装失败：' + r.job.error);
        await h.sleep(300);
      }
      assert.ok(ready, '60 秒内应转封装完成');
      const meta = JSON.parse(fs.readFileSync(path.join(d.tmp, 'cache', 'mp4', `${id}.json`), 'utf8'));
      const streams = await probeDuration(ff.ffprobe, path.join(d.tmp, 'cache', 'mp4', meta.file));
      const v = streams.find((s) => s.codec_type === 'video');
      const a = streams.find((s) => s.codec_type === 'audio');
      assert.ok(v && Math.abs(Number(v.duration) - 12) < 1.5, `视频时长应≈12s，实际 ${v && v.duration}`);
      assert.ok(a && Math.abs(Number(a.duration) - 12) < 1.5, `音频时长应≈12s，实际 ${a && a.duration}`);
    } finally {
      await d.stop();
    }
  });
});