'use strict';
// P0 回归证明：每条都对应一个「旧代码下失败」的可观察行为（不变量用例除外，已标注）。
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const h = require('./helpers');

let dash;      // 设了 token 的实例
let dashOpen;  // 免登录实例（现状默认）
let siblingDir;

before(async () => {
  dash = await h.startDashboard({ token: 't0ken' });
  dashOpen = await h.startDashboard({});
  // 目录穿越夹具：public 的同前缀兄弟目录（startsWith 反模式的判定条件）
  siblingDir = path.join(__dirname, '..', 'public-p0test');
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.writeFileSync(path.join(siblingDir, 'secret.txt'), 'TOPSECRET');
});

after(async () => {
  await dash?.stop();
  await dashOpen?.stop();
  fs.rmSync(siblingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function firstVideoId(d) {
  const r = await d.api('/api/videos');
  assert.strictEqual(r.status, 200);
  const j = JSON.parse(r.body.toString());
  assert.ok(j.list.length >= 1, '夹具场次应被扫描到');
  return j.list[0].id;
}

test('P0-4 转封装手动重试入口可达（旧：404）', async () => {
  const id = await firstVideoId(dash);
  const r = await dash.api(`/api/videos/${id}/remux`, { method: 'POST', body: {} });
  assert.strictEqual(r.status, 200, `应 200，实际 ${r.status}：${r.body}`);
  const j = JSON.parse(r.body.toString());
  assert.strictEqual(j.ok, true);
  assert.ok(['queued', 'running', 'done', 'error'].includes(j.job.status));
});

test('P0-5 Range 后缀字节返回文件尾部（旧：返回头部）', async () => {
  const id = await firstVideoId(dash);
  const r = await dash.api(`/media/raw/${id}?file=0`, { headers: { Range: 'bytes=-10' } });
  assert.strictEqual(r.status, 206);
  assert.strictEqual(r.headers['content-range'], 'bytes 90-99/100');
  assert.deepStrictEqual(r.body, h.fixtureBytes().subarray(90));
});

test('P0-5 不变量：普通 Range 区间行为不变', async () => {
  const id = await firstVideoId(dash);
  const r = await dash.api(`/media/raw/${id}?file=0`, { headers: { Range: 'bytes=10-19' } });
  assert.strictEqual(r.status, 206);
  assert.strictEqual(r.headers['content-range'], 'bytes 10-19/100');
  assert.deepStrictEqual(r.body, h.fixtureBytes().subarray(10, 20));
  const bad = await dash.api(`/media/raw/${id}?file=0`, { headers: { Range: 'bytes=200-300' } });
  assert.strictEqual(bad.status, 416);
});

test('P0-3 静态目录穿越被拦截（旧：200 泄露兄弟目录文件）', async () => {
  const r = await h.req(dashOpen.port, '/..%5Cpublic-p0test%5Csecret.txt');
  assert.ok([403, 404].includes(r.status), `应 403/404，实际 ${r.status}`);
  assert.ok(!r.body.toString().includes('TOPSECRET'), '不应泄露兄弟目录内容');
});

test('P0-2 伪造 Host 被拒（旧：200）', async () => {
  const r = await h.req(dash.port, '/api/health', { host: 'evil.example.com', headers: { 'x-token': 't0ken' } });
  assert.strictEqual(r.status, 403);
});

test('P0-2 不变量：本机 Host 正常放行', async () => {
  const a = await h.req(dash.port, '/api/health', { host: `127.0.0.1:${dash.port}`, headers: { 'x-token': 't0ken' } });
  assert.strictEqual(a.status, 200);
  const b = await h.req(dash.port, '/api/health', { host: `localhost:${dash.port}`, headers: { 'x-token': 't0ken' } });
  assert.strictEqual(b.status, 200);
});

test('P0-2 CORS 通配已移除（旧：*）', async () => {
  const r = await dash.api('/api/health');
  assert.strictEqual(r.headers['access-control-allow-origin'], undefined);
});

test('P0-2 媒体流只对本地来源回显 CORS（dev server / 打包 file://），外部 Origin 不回显', async () => {
  const host = `127.0.0.1:${dashOpen.port}`;
  const dev = await h.req(dashOpen.port, '/media/raw/not-exist', { host, headers: { Origin: 'http://localhost:5173' } });
  assert.strictEqual(dev.headers['access-control-allow-origin'], 'http://localhost:5173');
  const fileOrigin = await h.req(dashOpen.port, '/media/raw/not-exist', { host, headers: { Origin: 'null' } });
  assert.strictEqual(fileOrigin.headers['access-control-allow-origin'], 'null');
  const evil = await h.req(dashOpen.port, '/media/raw/not-exist', { host, headers: { Origin: 'http://evil.example' } });
  assert.strictEqual(evil.headers['access-control-allow-origin'], undefined);
  const api = await h.req(dashOpen.port, '/api/health', { host, headers: { Origin: 'http://localhost:5173' } });
  assert.strictEqual(api.headers['access-control-allow-origin'], undefined, '/api 不应放开跨域');
});

test('P0-1 合并面板反代已移除：配置里开启 mergerProxy 也不监听反代端口', async () => {
  await assert.rejects(
    h.req(dash.proxyPort, '/'),
    (e) => !!e && (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET'),
    '反代端口应拒绝连接'
  );
});

test('P0-1 合并面板联动已移除：overview 不再探测合并面板，/api/merger/* 返回 404', async () => {
  const r = await dash.api('/api/overview');
  assert.strictEqual(r.status, 200);
  const j = JSON.parse(r.body.toString());
  assert.strictEqual(j.merger, undefined, 'overview 不应再返回 merger 字段');
  const m = await dash.api('/api/merger/status');
  assert.strictEqual(m.status, 404);
});

test('P0-1 不变量：免登录实例同样不监听反代端口、不托管网页', async () => {
  await assert.rejects(
    h.req(dashOpen.proxyPort, '/'),
    (e) => !!e && (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET')
  );
  const root = await dashOpen.api('/');
  assert.strictEqual(root.status, 404);
  const health = await dashOpen.api('/api/health');
  assert.strictEqual(health.status, 200);
});

test('P0-2 畸形 cookie 不再 500（旧：URIError→500）', async () => {
  const r = await h.req(dash.port, '/api/health', { headers: { Cookie: 'dash_token=%' } });
  assert.strictEqual(r.status, 401);
});

test('P0-2 不变量：query/header/cookie 三种口令方式仍可用', async () => {
  const q = await h.req(dash.port, '/api/health?token=t0ken');
  assert.strictEqual(q.status, 200);
  const hd = await h.req(dash.port, '/api/health', { headers: { 'x-token': 't0ken' } });
  assert.strictEqual(hd.status, 200);
  const ck = await h.req(dash.port, '/api/health', { headers: { Cookie: 'dash_token=t0ken' } });
  assert.strictEqual(ck.status, 200);
});

test('P0-3 live 房间 id 白名单：穿越 id 拒绝且不落盘（旧：200+越界建目录）', async () => {
  const r = await dash.api('/api/rooms/..%5C..%5C..%5Cp0evil/live', { method: 'POST', body: {} });
  assert.strictEqual(r.status, 400, `应 400，实际 ${r.status}`);
  await h.sleep(300);
  assert.ok(!fs.existsSync(path.join(dash.tmp, 'p0evil')), '不应在缓存目录之外创建目录');
});

test('P0-3 不变量：HLS 缺失分片仍 404', async () => {
  const r = await dash.api('/media/hls/live-room1/seg_99999.ts');
  assert.strictEqual(r.status, 404);
});