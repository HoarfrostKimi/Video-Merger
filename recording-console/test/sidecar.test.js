'use strict';
// 场次元数据 sidecar（<video>.meta.json）：历史表为空时录像库也能拿到 liveId/标题/起止时间并正确归并
const test = require('node:test');
const assert = require('node:assert');
const { startDashboard } = require('./helpers');

test('sidecar：无历史记录时提供 liveId、标题与单场信息，且本身不被当成视频', async () => {
  const videoName = '2026-11-01 12-00-00-000.mp4';
  const meta = {
    version: 1,
    status: 'completed',
    platform: 'DouYin',
    channelId: '123',
    owner: '测试主播',
    title: 'sidecar 标题',
    liveId: 'live-xyz',
    liveStartTime: 1761970000000,
    recordStartTime: 1761970001000,
    recordEndTime: 1761973601000,
    durationSec: 3600
  };
  const dash = await startDashboard({
    files: [
      { name: videoName, content: Buffer.from([1, 2, 3, 4]) },
      { name: videoName + '.meta.json', content: JSON.stringify(meta) }
    ]
  });
  try {
    const r = await dash.api('/api/videos?force=1');
    assert.equal(r.status, 200);
    const json = JSON.parse(r.body.toString());
    assert.equal(json.list.length, 1, 'sidecar 不应被当成视频文件');
    const s = json.list[0];
    assert.equal(s.title, 'sidecar 标题');
    assert.ok(s.live, '应带 live 信息');
    assert.equal(s.live.liveId, 'live-xyz');
    assert.equal(s.live.title, 'sidecar 标题');
    assert.equal(s.live.source, 'meta');
    assert.equal(s.live.recordStartMs, meta.recordStartTime);
    assert.equal(s.live.recordEndMs, meta.recordEndTime);
    assert.equal(s.startMs, new Date(2026, 10, 1, 12, 0, 0, 0).getTime());
  } finally {
    await dash.stop();
  }
});

test('sidecar：同一 liveId 的碎片跨时间归并成一场（即使没有历史且标题不同）', async () => {
  const a = '2026-11-01 12-00-00-000 标题A.mp4';
  const b = '2026-11-01 14-30-00-000 标题A.mp4'; // 间隔 2.5 小时，超出 sessionGapMs
  const mk = (liveId, title) => JSON.stringify({ version: 1, status: 'completed', liveId, title, liveStartTime: 1761970000000, recordStartTime: 1761970001000, recordEndTime: 1761973601000 });
  const dash = await startDashboard({
    files: [
      { name: a, content: Buffer.from([1, 2, 3]) },
      { name: a + '.meta.json', content: mk('live-same', '标题A') },
      { name: b, content: Buffer.from([4, 5, 6]) },
      { name: b + '.meta.json', content: mk('live-same', '标题A') }
    ]
  });
  try {
    const r = await dash.api('/api/videos?force=1');
    const json = JSON.parse(r.body.toString());
    assert.equal(json.list.length, 1, '同一 liveId 的两段应并成一场');
    assert.equal(json.list[0].fileCount, 2);
    assert.equal(json.list[0].live.liveId, 'live-same');
  } finally {
    await dash.stop();
  }
});
