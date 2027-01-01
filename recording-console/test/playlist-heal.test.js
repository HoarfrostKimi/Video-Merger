'use strict';
// R5 证明：播放列表停更自愈。
// 复现「ffmpeg 活着但 index.m3u8 停更」：把 index.m3u8 换成同名目录，
// ffmpeg 的「写 tmp 再替换 rename」在 Windows 上对目录目标必失败 → 列表永久停更
// （与线上被未知占用顶住的表现一致：分片在写、列表不动）。
// 新代码：healStalePlaylists 发现停更 >20s 把旧目标挪走，ffmpeg 下一轮重建列表。
// 旧代码下本用例失败：没有自愈，列表一直是目录。
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('./helpers');

const ff = h.findFfmpeg();
const skip = !ff;

describe('R5 播放列表停更自愈（需要本机 ffmpeg）', () => {
  let mediaTmp;
  let growFlv;

  before(async () => {
    if (skip) return;
    mediaTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-heal-'));
    growFlv = path.join(mediaTmp, 'grow.flv');
    await h.runFfmpeg(ff.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=60',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=60',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '10',
      '-c:a', 'aac', '-f', 'flv', growFlv
    ]);
  });

  after(() => {
    if (mediaTmp) fs.rmSync(mediaTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test('列表被顶住停更后 20 余秒内自愈', { skip }, async () => {
    const full = fs.readFileSync(growFlv);
    const chunks = 30;
    const size = Math.ceil(full.length / chunks);
    const d = await h.startDashboard({ ffmpeg: ff, files: [{ name: h.sessionFileName(0, '.flv'), content: full.subarray(0, size) }] });
    let timer = null;
    let appended = 1;
    try {
      const id = JSON.parse((await d.api('/api/videos')).body).list[0].id;
      const filePath = d.files[0].path;
      const f = await d.api(`/api/videos/${id}/follow`, { method: 'POST', body: {} });
      assert.strictEqual(f.status, 200);
      timer = setInterval(() => {
        if (appended >= chunks) { clearInterval(timer); timer = null; return; }
        fs.appendFileSync(filePath, full.subarray(appended * size, (appended + 1) * size));
        appended++;
      }, 1000);
      const dir = path.join(d.tmp, 'cache', 'hls', `follow-${id}`);
      const pl = path.join(dir, 'index.m3u8');
      await h.waitFor(async () => fs.existsSync(pl) && fs.statSync(pl).isFile(), 15000, 200);
      // 顶住替换 rename：同名目录让 ffmpeg 的替换必失败。
      // Windows 上 ffmpeg 可能正短暂占用 index.m3u8，rename 偶发 EBUSY，重试几次再制造「顶住」
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(pl, pl + '.orig');
          break;
        } catch (e) {
          if (attempt >= 15) throw e;
          await h.sleep(100);
        }
      }
      fs.mkdirSync(pl);
      const stuckAt = Date.now();
      await h.waitFor(async () => fs.existsSync(pl) && fs.statSync(pl).isFile() && Date.now() - fs.statSync(pl).mtimeMs < 8000, 45000, 500);
      const healedIn = Date.now() - stuckAt;
      assert.ok(healedIn < 40000, `自愈应 <40s，实际 ${healedIn}ms`);
      const body = fs.readFileSync(pl, 'utf8');
      assert.ok(body.includes('#EXTM3U'), '重建的应是播放列表');
    } finally {
      if (timer) clearInterval(timer);
      await d.stop();
    }
  });
});