'use strict';
// 回归：默认 HLS 并发上限由 4 提高到 12（支撑监控室 3×3 多画面并发临时流）。
// 覆盖：默认值直接断言、用户显式配置优先不被默认值覆盖、HTTP /api/config 的 hlsLimit 跟随默认值。
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const h = require('./helpers');

const CONFIG_JS = path.join(__dirname, '..', 'src', 'config.js');

describe('HLS 默认并发上限（config 层）', () => {
  let tmp, cfg;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-hls-max-'));
    // 指向不存在的配置文件：config 模块走 DEFAULTS（模块在 require 时固化 CONFIG_PATH）
    process.env.RECORDING_CONSOLE_CONFIG = path.join(tmp, 'missing-config.json');
    cfg = require('../src/config');
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test('默认 maxSessions 为 12，且 ≥9（满足 3×3 监播墙）', () => {
    const c = cfg.get();
    assert.strictEqual(c.hls.maxSessions, 12, `默认 maxSessions 应为 12，实际 ${c.hls.maxSessions}`);
    assert.ok(c.hls.maxSessions >= 9, `maxSessions 应 ≥9，实际 ${c.hls.maxSessions}`);
  });
});

describe('HLS 并发上限（用户显式配置优先）', () => {
  let tmp;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-hls-override-'));
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  // CONFIG_PATH 在模块加载时固化，覆盖值必须在全新子进程里 require config 才能生效。
  function readMaxSessions(hlsOverride) {
    const cfgPath = path.join(tmp, `cfg-${hlsOverride.maxSessions}.json`);
    fs.writeFileSync(cfgPath, JSON.stringify({ hls: hlsOverride }), 'utf8');
    const script = `const cfg = require(${JSON.stringify(CONFIG_JS)}); process.stdout.write(String(cfg.get().hls.maxSessions));`;
    const out = execFileSync(process.execPath, ['-e', script], {
      env: { ...process.env, RECORDING_CONSOLE_CONFIG: cfgPath },
      windowsHide: true
    });
    return parseInt(out.toString().trim(), 10);
  }

  test('用户显式写 maxSessions=4 时以用户配置为准，不被默认 12 覆盖', () => {
    assert.strictEqual(readMaxSessions({ maxSessions: 4 }), 4, '显式配置 4 不应被默认值覆盖');
  });

  test('用户显式写 maxSessions=12 原样保留（无上限 clamp，不会被截断到旧默认 4）', () => {
    assert.strictEqual(readMaxSessions({ maxSessions: 12 }), 12, '显式配置 12 应原样保留');
  });
});

describe('HLS 默认并发上限（HTTP 层）', () => {
  let d;

  before(async () => {
    d = await h.startDashboard({});
  });

  after(async () => { await d?.stop(); });

  test('配置未显式提供 hls.maxSessions 时，/api/config 的 hlsLimit 为 12', async () => {
    const r = await d.api('/api/config');
    assert.strictEqual(r.status, 200, `/api/config 应 200：${r.body}`);
    const j = JSON.parse(r.body.toString());
    assert.strictEqual(j.hlsLimit, 12, `hlsLimit 应跟随默认 12，实际 ${j.hlsLimit}`);
    assert.ok(j.hlsLimit >= 9, `hlsLimit 应 ≥9，实际 ${j.hlsLimit}`);
  });
});
