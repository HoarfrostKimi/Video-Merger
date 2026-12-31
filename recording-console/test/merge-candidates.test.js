'use strict';
// 「录完即合」候选接口 GET /api/merge-candidates：只返回已结束录制场次（带真实文件路径），
// 不返回录制中的场次与合并成品，after 按 endMs 过滤（严格大于）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { startDashboard } = require('./helpers');

const pad = (n) => String(n).padStart(2, '0');

test('merge-candidates：返回已结束场次，files[0].path 指向真实文件且不含 kind，按 endMs 升序', async () => {
  const dash = await startDashboard({ fileCount: 2 }); // 两场间隔 31 分钟，不会被并成一场
  try {
    const r = await dash.api('/api/merge-candidates?after=0');
    assert.equal(r.status, 200);
    const json = JSON.parse(r.body.toString());
    assert.ok(Number.isFinite(json.now), '应返回 now');
    assert.equal(json.candidates.length, 2, '应返回两个已结束场次');

    const [a, b] = json.candidates;
    assert.ok(a.endMs <= b.endMs, '应按 endMs 升序');
    assert.equal(a.title, '测试标题0');
    assert.equal(b.title, '测试标题1');
    assert.equal(a.owner, '测试主播');
    assert.equal(a.platform, 'DouYin');
    assert.equal(a.liveId, null);
    assert.equal(a.totalSize, 100);

    assert.ok(!('kind' in a), '候选不应带 kind（合并器只处理录制场次）');
    assert.ok(Array.isArray(a.files) && a.files.length === 1);
    assert.equal(a.files[0].path, dash.files[0].path);
    assert.ok(fs.existsSync(a.files[0].path), 'files[0].path 应指向真实存在的文件');
    assert.equal(a.files[0].name, dash.files[0].name);
    assert.equal(a.files[0].size, 100);
    assert.equal(a.files[0].path, path.join(dash.ownerDir, dash.files[0].name));
    assert.ok(a.endMs > a.startMs, '已结束场次 endMs 应晚于 startMs');

    // after 过滤：等于某个场次 endMs 时该场次不再返回（严格大于）
    const r2 = await dash.api(`/api/merge-candidates?after=${a.endMs}`);
    const json2 = JSON.parse(r2.body.toString());
    assert.equal(json2.candidates.length, 1);
    assert.equal(json2.candidates[0].title, '测试标题1');

    const r3 = await dash.api(`/api/merge-candidates?after=${b.endMs}`);
    const json3 = JSON.parse(r3.body.toString());
    assert.equal(json3.candidates.length, 0);
  } finally {
    await dash.stop();
  }
});

test('merge-candidates：limit 生效且夹在 1..100', async () => {
  const dash = await startDashboard({ fileCount: 3 });
  try {
    const one = JSON.parse((await dash.api('/api/merge-candidates?after=0&limit=1')).body.toString());
    assert.equal(one.candidates.length, 1);
    assert.equal(one.candidates[0].title, '测试标题0', 'limit 截断应保留最早结束的场次');

    const bad = JSON.parse((await dash.api('/api/merge-candidates?after=0&limit=0')).body.toString());
    assert.equal(bad.candidates.length, 3, 'limit 非法时回退默认 20');
  } finally {
    await dash.stop();
  }
});

test('merge-candidates：不返回录制中的场次与合并成品', async () => {
  const dash = await startDashboard({ fileCount: 1 });
  try {
    // 新建一个「正在录制」的 flv：mtime 为当前时间 → library 判定 recording；新文件会改变目录 mtime 触发重扫
    const now = new Date();
    const recName = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}-000 正在录制.flv`;
    const recPath = path.join(dash.ownerDir, recName);
    fs.writeFileSync(recPath, Buffer.from([1, 2, 3, 4]));
    fs.utimesSync(recPath, now, now);

    // 合并成品放在 mergedDir（kind=merged），不应出现在候选里
    const mergedName = '测试标题_2026-11-01_120000.mp4';
    fs.writeFileSync(path.join(dash.tmp, 'merged', mergedName), Buffer.from([9, 9, 9]));

    // 强制重扫拿到最新目录内容；确认录制中场次与合并成品都已出现在 /api/videos
    const vids = JSON.parse((await dash.api('/api/videos?force=1')).body.toString());
    const titles = vids.list.map((v) => v.title);
    assert.ok(vids.list.some((v) => v.recording), `应能识别出录制中场次：${titles.join('|')}`);
    assert.ok(vids.list.some((v) => v.kind === 'merged'), `应能识别出合并成品：${titles.join('|')}`);

    const json = JSON.parse((await dash.api('/api/merge-candidates?after=0')).body.toString());
    assert.equal(json.candidates.length, 1, '只应返回已结束的录制场次');
    assert.equal(json.candidates[0].title, '测试标题0');
    assert.ok(!json.candidates.some((c) => c.title === '正在录制'));
    assert.ok(!json.candidates.some((c) => c.title === '测试标题'));
  } finally {
    await dash.stop();
  }
});

test('merge-candidates：文件已被删除的场次不返回', async () => {
  const dash = await startDashboard({ fileCount: 1 });
  try {
    // 先让库完成一次扫描（候选存在）
    const before = JSON.parse((await dash.api('/api/merge-candidates?after=0')).body.toString());
    assert.equal(before.candidates.length, 1);

    // 删除源文件：无论命中旧缓存（靠 exists 校验过滤）还是触发重扫（场次已不存在），都不应再返回
    fs.unlinkSync(dash.files[0].path);
    const after = JSON.parse((await dash.api('/api/merge-candidates?after=0')).body.toString());
    assert.equal(after.candidates.length, 0, '源文件已不存在的场次不应作为候选');
  } finally {
    await dash.stop();
  }
});
