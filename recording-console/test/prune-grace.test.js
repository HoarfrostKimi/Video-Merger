'use strict';
// R5 证明：录制中场次每次点播放都会重转（源文件一直在长，缓存签名永远过期），
// 重转完成时旧成品若被立刻删掉，手机上正在播的那一版就会扑空（ Range 请求换文件/404）。
// 不变量：10 分钟内生成的旧成品跳过清理，交给 LRU；新成品正常对外。
// 旧代码下本用例失败：pruneOldVersions 无条件 unlink 同场次旧版本。
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('./helpers');

const ff = h.findFfmpeg();
const skip = !ff;

describe('R5 重转不删正在播的旧成品（需要本机 ffmpeg）', () => {
  let mediaTmp;
  let smallFlv;

  before(async () => {
    if (skip) return;
    mediaTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-prune-'));
    smallFlv = path.join(mediaTmp, 'small.flv');
    await h.runFfmpeg(ff.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '10',
      '-c:a', 'aac', '-f', 'flv', smallFlv
    ]);
  });

  after(() => {
    if (mediaTmp) fs.rmSync(mediaTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test('二次重转保留 10 分钟内的旧成品', { skip }, async () => {
    const d = await h.startDashboard({ ffmpeg: ff, files: [{ name: h.sessionFileName(0, '.flv'), content: fs.readFileSync(smallFlv) }] });
    try {
      const id = JSON.parse((await d.api('/api/videos')).body).list[0].id;
      const mp4Dir = path.join(d.tmp, 'cache', 'mp4');
      const versions = () => fs.readdirSync(mp4Dir).filter((n) => n.startsWith(id) && n.endsWith('.mp4'));
      const waitReady = async () => {
        const t0 = Date.now();
        while (Date.now() - t0 < 30000) {
          const r = JSON.parse((await d.api(`/api/videos/${id}/play`)).body);
          if (r.ready) return r;
          await h.sleep(100);
        }
        throw new Error('30 秒内未转封装完成');
      };
      await waitReady();
      const v1 = versions();
      assert.strictEqual(v1.length, 1, `首转应只有一个成品，实际 ${v1}`);
      // 模拟录制中源文件继续生长：改 mtime 让缓存签名过期
      const now = new Date();
      fs.utimesSync(d.files[0].path, now, now);
      // 等扫描把新 mtime 带进 session（签名才会过期），避免触发时序竞态
      const touched = Math.round(now.getTime());
      await h.waitFor(async () => {
        const list = JSON.parse((await d.api('/api/videos')).body).list;
        const s = list.find((x) => x.id === id);
        return s && Math.round(s.files[0].mtimeMs) === touched;
      }, 30000, 500);
      await d.api(`/api/videos/${id}/remux`, { method: 'POST', body: {} });
      // 直接盯 meta 换版，不靠 /play 的 ready（旧 sig 未刷新时 ready 会提前返回）
      const metaPath = path.join(mp4Dir, `${id}.json`);
      await h.waitFor(async () => {
        try {
          return JSON.parse(fs.readFileSync(metaPath, 'utf8')).file !== v1[0];
        } catch (e) {
          return false;
        }
      }, 30000, 200);
      const v2 = versions();
      assert.ok(v2.includes(v1[0]), `首转成品 ${v1[0]} 不应被删（10 分钟宽限），实际 ${v2}`);
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      assert.ok(v2.includes(meta.file), 'meta 应指向新成品');
      assert.notStrictEqual(meta.file, v1[0], '二次重转应产出新版本');
    } finally {
      await d.stop();
    }
  });
});