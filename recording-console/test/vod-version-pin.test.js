'use strict';
// 录制中场次「看已录部分」播放途中再次重转：播放器手里的成品不能被换掉/删掉。
// 旧代码：/media/mp4/:id 永远解析到最新成品 → 第二次重转后同一 URL 内容变了
// （Range 偏移错乱 → 解码卡死 → 手机浏览器弹「视频播放失败」），且旧成品被立刻清掉。
// 新代码：play 返回带 ?v= 的版本 URL，锁定播放那一刻的成品；旧成品在保留窗口内不删。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const h = require('./helpers');

test('vod 版本锁定：重转不换正在播的成品', async () => {
  const ff = h.findFfmpeg();
  const d = await h.startDashboard({ ffmpeg: ff, files: [{ name: h.sessionFileName(0, '.flv'), content: Buffer.alloc(0) }] });
  try {
    const src = d.files[0].path;
    await h.runFfmpeg(ff.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '10', '-c:a', 'aac', '-f', 'flv', src]);
    await h.waitFor(async () => JSON.parse((await d.api('/api/videos')).body).list[0].totalSize > 0, 20000, 500);
    const id = JSON.parse((await d.api('/api/videos')).body).list[0].id;

    const playReady = async () => {
      const t0 = Date.now();
      for (;;) {
        const r = JSON.parse((await d.api(`/api/videos/${id}/play`)).body);
        if (r.ready) return r;
        if (r.job && r.job.status === 'error') throw new Error('remux 失败：' + r.job.error);
        if (Date.now() - t0 > 60000) throw new Error('等 ready 超时');
        await h.sleep(700);
      }
    };
    const r1 = await playReady();
    assert.ok(r1.url.includes('?v='), 'play 应返回带版本号的 URL');
    const g1 = await d.api(r1.url, { headers: { Range: 'bytes=0-1023' } });
    assert.strictEqual(g1.status, 206);
    const etag1 = g1.headers.etag;

    // 模拟录制继续：源文件 mtime 前进 → 签名变 → 再点播放会重转出新成品
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(src, future, future);
    await h.sleep(6000); // 扫描间隔 5s，等库里的签名刷新
    const r2 = await playReady();
    assert.ok(r2.url.includes('?v='), '重转后也应带版本号');
    assert.notStrictEqual(r2.url, r1.url, '第二次应拿到新版本');

    // 关键断言：旧版本 URL 仍服务旧内容（etag 不变），而不是被换成新成品或 404
    const g1b = await d.api(r1.url, { headers: { Range: 'bytes=0-1023' } });
    assert.strictEqual(g1b.status, 206, '旧版本 URL 不应 404/202');
    assert.strictEqual(g1b.headers.etag, etag1, '旧版本 URL 内容不能被换掉');
    const g2 = await d.api(r2.url, { headers: { Range: 'bytes=0-1023' } });
    assert.strictEqual(g2.status, 206);
    assert.notStrictEqual(g2.headers.etag, etag1, '新版本应是另一份内容');
  } finally {
    await d.stop();
  }
});