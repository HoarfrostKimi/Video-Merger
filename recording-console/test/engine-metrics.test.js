'use strict';
// 录制引擎实时指标接口：GET /api/engine/metrics 应把引擎 /metrics 的普通对象原样透传为 { metrics }。
// 引擎不可达时返回 200 + { metrics: null }，让设置页显示「引擎未运行或暂时不可用」而不是整页报错。
const test = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

test('GET /api/engine/metrics 返回引擎指标（引擎/录制中数量可读）', async () => {
  const d = await h.startDashboard();
  try {
    const res = await d.api('/api/engine/metrics');
    assert.strictEqual(res.status, 200);
    const body = JSON.parse(res.body.toString('utf8'));
    assert.ok(body.metrics, '应返回 metrics 对象');
    assert.strictEqual(body.metrics.engine, 'video-merger-recorder');
    assert.strictEqual(body.metrics.recording, 1);
    assert.strictEqual(body.metrics.rooms, 3);
    assert.strictEqual(body.metrics.rssMB, 88.8);
    assert.strictEqual(body.metrics.eventLoopDelayP99Ms, 12.3);
    assert.strictEqual(body.metrics.historyRevision, 7);
    assert.ok(d.engineState.counts.metrics >= 1, '应实际请求引擎 /metrics');
  } finally {
    await d.stop();
  }
});

test('引擎不可达时 GET /api/engine/metrics 返回 metrics: null（不 500）', async () => {
  const d = await h.startDashboard();
  try {
    // 关掉 stub：引擎端口拒绝连接 → engineClient 抛错 → 路由兜底为 null
    await new Promise((resolve) => d.engineStubSrv ? d.engineStubSrv.close(resolve) : resolve());
    const res = await d.api('/api/engine/metrics');
    assert.strictEqual(res.status, 200);
    const body = JSON.parse(res.body.toString('utf8'));
    assert.strictEqual(body.metrics, null);
  } finally {
    await d.stop();
  }
});
