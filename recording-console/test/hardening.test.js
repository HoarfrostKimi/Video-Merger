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

test('纯 API 边界：静态页、旧网页路由与导航路径一律 404（不再托管任何前端页面）', async () => {
  for (const p of ['/', '/index.html', '/app.js', '/not-exist-xyz.js', '/some/client/path', '/go/merger', '/?embed=1']) {
    const r = await open.api(p);
    assert.strictEqual(r.status, 404, `${p} 应 404，实际 ${r.status}`);
    assert.ok(!/text\/html/i.test(String(r.headers['content-type'] || '')), `${p} 不应返回 HTML`);
    const j = JSON.parse(r.body.toString());
    assert.match(String(j.error), /只提供本机 API/, `${p} 应明确说明只提供本机 API：${r.body}`);
  }
  // 旧合并面板接口全部下线
  for (const p of ['/api/merger/status', '/api/merger/groups']) {
    const r = await open.api(p);
    assert.strictEqual(r.status, 404, `${p} 应 404，实际 ${r.status}`);
  }
  const merge = await open.api('/api/merger/merge', { method: 'POST', body: { key: 'x' } });
  assert.strictEqual(merge.status, 404);
});

test('安全响应头存在', async () => {
  const r = await open.api('/api/health');
  assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
  assert.strictEqual(r.headers['referrer-policy'], 'no-referrer');
});

test('纯 API 鉴权：x-token 可访问、无口令 401、不再下发浏览器会话 cookie；合法 cookie 仍兼容', async () => {
  const r = await dash.api('/api/health');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['set-cookie'], undefined, '纯 API 由桌面端代理调用，不下发 Set-Cookie');
  const noAuth = await h.req(dash.port, '/api/health');
  assert.strictEqual(noAuth.status, 401);
  const viaQuery = await h.req(dash.port, '/api/health?token=t0ken');
  assert.strictEqual(viaQuery.status, 200, 'query 口令仍可用');
  const cookie = await h.req(dash.port, '/api/health', { headers: { Cookie: 'dash_token=t0ken' } });
  assert.strictEqual(cookie.status, 200, '仅带合法 cookie 仍可访问（向后兼容）');
  const wrong = await h.req(dash.port, '/api/health', { headers: { Cookie: 'dash_token=bad' } });
  assert.strictEqual(wrong.status, 401);
});

test('纯 API 边界：设口令后旧 /go/merger 也不得放行或跳转（一律 404）', async () => {
  const g = await h.req(dash.port, '/go/merger?token=t0ken');
  assert.strictEqual(g.status, 404);
  assert.strictEqual(g.headers.location, undefined, '不得再 302 跳转到合并面板/反代');
  assert.strictEqual(g.headers['set-cookie'], undefined);
  // 反代端口即使配置为 enabled:true 也不监听
  await assert.rejects(
    h.req(dash.proxyPort, '/'),
    (e) => !!e && (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET'),
    '合并面板反代端口不应被监听'
  );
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
