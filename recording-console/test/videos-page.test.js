'use strict';
// 视频库分页/服务端筛选回归。
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

let d;

before(async () => {
  d = await h.startDashboard({ fileCount: 5 });
});

after(async () => {
  await d?.stop();
});

test('limit/offset 分页互不重叠且返回 total', async () => {
  const p1 = JSON.parse((await d.api('/api/videos?limit=2&offset=0')).body);
  const p2 = JSON.parse((await d.api('/api/videos?limit=2&offset=2')).body);
  assert.strictEqual(p1.total, 5);
  assert.strictEqual(p2.total, 5);
  assert.strictEqual(p1.list.length, 2);
  assert.strictEqual(p2.list.length, 2);
  assert.ok(!p1.list.some((a) => p2.list.some((b) => a.id === b.id)), '两页不应重叠');
  assert.strictEqual(p1.offset, 0);
  assert.strictEqual(p2.offset, 2);
});

test('服务端关键词和日期筛选生效', async () => {
  const byTitle = JSON.parse((await d.api(`/api/videos?q=${encodeURIComponent('测试标题3')}`)).body);
  assert.strictEqual(byTitle.total, 1, `按标题应命中 1 条，实际 ${byTitle.total}`);
  const byDate = JSON.parse((await d.api('/api/videos?q=2026-11-01')).body);
  assert.strictEqual(byDate.total, 5, `按开播日期应命中 5 条，实际 ${byDate.total}`);
});
