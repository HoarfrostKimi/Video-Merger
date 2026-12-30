'use strict';
// 服务端加固回归：跨站写保护、HLS 按 key 停流、静态资源 404、端口/口令 cookie、批量添加去重。
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

let dash;
let open;

before(async () => {
  dash = await h.startDashboard({ token: 't0ken' });
  open = await h.startDashboard({});
});

after(async () => {
  await dash?.stop();
  await open?.stop();
});

test('跨站 Origin 的写请求被拒（403）', async () => {
  const r = await dash.api('/api/rooms/room1/stop', {
    method: 'POST',
    headers: { Origin: 'http://evil.example' }
  });
  assert.strictEqual(r.status, 403, `应 403，实际 ${r.status}：${r.body}`);
});

test('Sec-Fetch-Site: cross-site 的写请求被拒（403）', async () => {
  const r = await open.api('/api/rooms/room1/start', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'cross-site' }
  });
  assert.strictEqual(r.status, 403);
});

test('无 Origin 的写请求（curl/测试 helper）仍可用', async () => {
  const r = await dash.api('/api/rooms/room1/stop', { method: 'POST' });
  assert.strictEqual(r.status, 200, `应 200，实际 ${r.status}：${r.body}`);
});

test('POST /api/hls/:key/stop 可幂等停止（不依赖 ffmpeg）', async () => {
  const r = await open.api('/api/hls/live-room1/stop', { method: 'POST' });
  assert.strictEqual(r.status, 200);
  const j = JSON.parse(r.body.toString());
  assert.strictEqual(j.ok, true);
  assert.strictEqual(j.key, 'live-room1');
  const bad = await open.api('/api/hls/..%2F..%5Cevil/stop', { method: 'POST' });
  assert.strictEqual(bad.status, 404);
});

test('缺失的带扩展名静态资源返回 404，导航路径回退 index.html', async () => {
  const miss = await open.api('/not-exist-xyz.js');
  assert.strictEqual(miss.status, 404, `缺失 js 应 404，实际 ${miss.status}`);
  const root = await open.api('/');
  assert.strictEqual(root.status, 200);
  assert.ok(root.body.toString().includes('录播控制台'));
  const spa = await open.api('/some/client/path');
  assert.strictEqual(spa.status, 200);
  assert.ok(spa.body.toString().includes('录播控制台'));
});

test('安全响应头存在', async () => {
  const r = await open.api('/api/health');
  assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
  assert.strictEqual(r.headers['referrer-policy'], 'no-referrer');
});

test('口令认证通过后下发 HttpOnly cookie，后续仅靠 cookie 可访问', async () => {
  const r = await dash.api('/api/health');
  assert.strictEqual(r.status, 200);
  const setCookie = r.headers['set-cookie'];
  assert.ok(Array.isArray(setCookie) && setCookie.length >= 1, '应返回 Set-Cookie');
  const raw = setCookie.find((c) => c.startsWith('dash_token='));
  assert.ok(raw, `Set-Cookie 缺 dash_token：${setCookie}`);
  assert.match(raw, /HttpOnly/);
  assert.match(raw, /SameSite=Lax/);
  const cookie = raw.split(';')[0];
  const c = await h.req(dash.port, '/api/health', { headers: { Cookie: cookie } });
  assert.strictEqual(c.status, 200, '仅带 cookie 应访问成功');
  const again = await h.req(dash.port, '/api/health', { headers: { Cookie: cookie } });
  assert.strictEqual(again.headers['set-cookie'], undefined, '已有合法 cookie 不应重复下发');
});

test('开启口令后 /go/merger?token= 认证并携 cookie 跳转反代', async () => {
  const g = await h.req(dash.port, '/go/merger?token=t0ken');
  assert.strictEqual(g.status, 302);
  assert.ok(String(g.headers.location).startsWith(`http://127.0.0.1:${dash.proxyPort}/`), `Location 异常：${g.headers.location}`);
  const setCookie = g.headers['set-cookie'];
  assert.ok(Array.isArray(setCookie) && setCookie.length >= 1, '跳转响应应下发 cookie');
  const cookie = setCookie.find((c) => c.startsWith('dash_token=')).split(';')[0];
  const p = await h.req(dash.proxyPort, '/', { headers: { Cookie: cookie } });
  assert.strictEqual(p.status, 200, `反代应接受 cookie，实际 ${p.status}`);
  assert.ok(p.body.toString().includes('merger-panel'));
});

test('同一批重复添加只成功一次（服务端兜底）', async () => {
  // helpers 的 blt stub 对 resolve-channel/add 返回空 payload，两次解析会落到同一个 key，
  // 足以验证服务端在 roomsCache 尚未刷新时正确识别同批重复。
  const r = await open.api('/api/rooms', { method: 'POST', body: { urls: ['dup-a', 'dup-b'], autoCheck: true } });
  assert.strictEqual(r.status, 200, `应 200，实际 ${r.status}：${r.body}`);
  const j = JSON.parse(r.body.toString());
  const ok = j.results.filter((x) => x.ok);
  assert.strictEqual(ok.length, 1, `同批重复只应成功一次：${JSON.stringify(j.results)}`);
  assert.ok(j.results.some((x) => !x.ok && x.exists), '第二个应标记为已存在');
});
