'use strict';
// R5 根因证明：客户端中途断开 Range 请求后，服务端必须关掉文件读流。
// 旧代码 createReadStream.pipe(res) 不挂 res close 清理 → fd 泄漏；
// Windows 上被占用的文件 rename/unlink 必失败 → ffmpeg 播放列表 rename 被顶住、
// 播放列表停更 → 手机 hls.js 全程 404 卡死（本次「视频播放失败」的根因）。
// 观察方式：abort 一个 Range 请求后立刻 rename 源文件；旧代码 EPERM/EBUSY，新代码成功。
// （Linux 上 rename 不受打开句柄影响，本用例在 Linux 旧代码也会过；部署环境为 Windows。）
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const h = require('./helpers');

describe('R5 中断请求不泄漏文件句柄', () => {
  test('abort Range 后源文件可 rename（旧：句柄泄漏顶住 rename）', async () => {
    const buf = Buffer.alloc(64 * 1024 * 1024, 7); // 64MB，保证 localhost 下 pipe 仍在进行时就 abort
    const d = await h.startDashboard({ files: [{ name: h.sessionFileName(0, '.mp4'), content: buf }] });
    try {
      const id = JSON.parse((await d.api('/api/videos')).body).list[0].id;
      const file = d.files[0].path;
      await new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port: d.port, path: `/media/raw/${id}?file=0`, headers: { Range: 'bytes=0-' } }, (res) => {
          res.once('data', () => {
            req.destroy(); // 模拟手机切走 / hls.js 重试中断
            resolve();
          });
        });
        req.on('error', () => resolve()); // destroy 触发的 ECONNRESET 属预期
        setTimeout(() => reject(new Error('Range 请求 10 秒没出数据')), 10000);
      });
      await h.sleep(400); // 等服务端 res close 事件跑完
      const target = file + '.renamed';
      // Windows 上 socket 关闭到内核释放文件句柄偶尔有几十到几百毫秒延迟，整包全量门禁并行跑测试时会更明显。
      // 这里只对 EBUSY/EPERM 短暂重试（最多 2 秒）；真实句柄泄漏会一直占用，照样失败。
      let lastErr = null;
      for (let i = 0; i < 20; i++) {
        try {
          fs.renameSync(file, target);
          lastErr = null;
          break;
        } catch (e) {
          if (e.code !== 'EBUSY' && e.code !== 'EPERM') throw e;
          lastErr = e;
          await h.sleep(100);
        }
      }
      if (lastErr) throw lastErr;
      fs.renameSync(target, file);
    } finally {
      await d.stop();
    }
  });
});