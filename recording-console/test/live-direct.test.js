'use strict';
// 直播间直播流直连接口：/api/rooms/:id/stream 只返回 biliLive-tools 的原始直播地址，不起 ffmpeg/转封装
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

let dash;

before(async () => {
  dash = await h.startDashboard({});
});

after(async () => {
  await dash?.stop();
});

test('直连直播流：返回原始 flv 地址与协议，且不创建 HLS 转封装会话', async () => {
  dash.bltState.streamUrl = null; // stub 默认返回 http://127.0.0.1:<stub>/dead.flv
  const r = await dash.api('/api/rooms/room1/stream', { method: 'POST', body: {} });
  assert.strictEqual(r.status, 200, `应 200，实际 ${r.status}：${r.body}`);
  const j = JSON.parse(r.body.toString());
  assert.ok(/\/dead\.flv$/.test(j.url), `应返回原始 flv 地址，实际 ${j.url}`);
  assert.strictEqual(j.protocol, 'flv');
  assert.ok(dash.bltState.counts.stream >= 1, '应向上游取直播地址');
  const hls = await dash.api('/api/hls');
  assert.deepStrictEqual(JSON.parse(hls.body.toString()).list, [], '不应创建 HLS 转封装会话');
});

test('直连直播流：m3u8 地址识别为 hls', async () => {
  dash.bltState.streamUrl = 'https://cdn.example.com/live/room1.m3u8?sign=x';
  try {
    const r = await dash.api('/api/rooms/room1/stream', { method: 'POST', body: {} });
    assert.strictEqual(r.status, 200);
    const j = JSON.parse(r.body.toString());
    assert.strictEqual(j.url, 'https://cdn.example.com/live/room1.m3u8?sign=x');
    assert.strictEqual(j.protocol, 'hls');
  } finally {
    dash.bltState.streamUrl = null;
  }
});

test('直连直播流：非法房间 id 拒绝', async () => {
  const r = await dash.api('/api/rooms/..%5C..%5Cevil/stream', { method: 'POST', body: {} });
  assert.strictEqual(r.status, 400);
});
