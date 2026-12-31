'use strict';
// O-15：录制活跃时媒体任务让路 —— 纯函数与状态归一测试。
// 与 mp4-cap.test.js 一样：在 require config/media 之前先把配置指向临时目录，
// 不读写真实 config.json / cache，不访问网络，不依赖本机 ffmpeg。
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-media-sched-'));
const cfgPath = path.join(tmpRoot, 'config.json');
fs.writeFileSync(
  cfgPath,
  JSON.stringify({
    cacheDir: path.join(tmpRoot, 'cache'),
    engine: { base: 'http://127.0.0.1:1', timeoutMs: 1000 },
    merger: { base: 'http://127.0.0.1:1', configPaths: [path.join(tmpRoot, 'merger-config.json')] }
  }),
  'utf8'
);
process.env.RECORDING_CONSOLE_CONFIG = cfgPath;

let media;
before(() => {
  media = require('../src/media');
});
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('computeRemuxLimit（转封装并发让路）', () => {
  test('没有活跃录制时保持基础并发', () => {
    assert.strictEqual(media.computeRemuxLimit(2, 0), 2);
    assert.strictEqual(media.computeRemuxLimit(3, 0), 3);
    assert.strictEqual(media.computeRemuxLimit(1, 0), 1);
  });

  test('base=2 时只要有录制就降为 1（再多的录制也不再降，至少保留 1 路）', () => {
    assert.strictEqual(media.computeRemuxLimit(2, 1), 1);
    assert.strictEqual(media.computeRemuxLimit(2, 2), 1);
    assert.strictEqual(media.computeRemuxLimit(2, 50), 1);
  });

  test('base=3 时按活跃录制数逐路让出，最低为 1', () => {
    assert.strictEqual(media.computeRemuxLimit(3, 1), 2);
    assert.strictEqual(media.computeRemuxLimit(3, 2), 1);
    assert.strictEqual(media.computeRemuxLimit(3, 99), 1);
  });

  test('base=1 恒为 1', () => {
    assert.strictEqual(media.computeRemuxLimit(1, 0), 1);
    assert.strictEqual(media.computeRemuxLimit(1, 1), 1);
    assert.strictEqual(media.computeRemuxLimit(1, 100), 1);
  });

  test('异常 base（0 / NaN / 负数）不低于 1', () => {
    assert.strictEqual(media.computeRemuxLimit(0, 0), 1);
    assert.strictEqual(media.computeRemuxLimit(NaN, 0), 1);
    assert.strictEqual(media.computeRemuxLimit(-5, 0), 1);
    assert.strictEqual(media.computeRemuxLimit(0, 3), 1);
  });
});

describe('computeHlsIdleTimeoutMs（HLS 空闲回收阈值）', () => {
  test('没有活跃录制时原样返回 baseMs', () => {
    assert.strictEqual(media.computeHlsIdleTimeoutMs(90000, 0), 90000);
    assert.strictEqual(media.computeHlsIdleTimeoutMs(120000, 0), 120000);
  });

  test('录制活跃时减半', () => {
    assert.strictEqual(media.computeHlsIdleTimeoutMs(90000, 1), 45000);
    assert.strictEqual(media.computeHlsIdleTimeoutMs(90000, 5), 45000);
    assert.strictEqual(media.computeHlsIdleTimeoutMs(120000, 2), 60000);
  });

  test('减半后不低于 15 秒下限，同时不超过 baseMs', () => {
    assert.strictEqual(media.computeHlsIdleTimeoutMs(20000, 1), 15000);
    assert.strictEqual(media.computeHlsIdleTimeoutMs(16000, 1), 15000);
    assert.strictEqual(media.computeHlsIdleTimeoutMs(10000, 1), 10000);
    assert.ok(media.computeHlsIdleTimeoutMs(90000, 1) >= 15000);
  });

  test('异常 active 按 0 处理、异常 baseMs 回退 90000', () => {
    assert.strictEqual(media.computeHlsIdleTimeoutMs(90000, -3), 90000);
    assert.strictEqual(media.computeHlsIdleTimeoutMs(90000, NaN), 90000);
    assert.strictEqual(media.computeHlsIdleTimeoutMs(0, 1), 45000);
  });
});

describe('computeHlsMaxSessions（HLS 会话上限）', () => {
  test('没有活跃录制时等于 base', () => {
    assert.strictEqual(media.computeHlsMaxSessions(12, 0), 12);
    assert.strictEqual(media.computeHlsMaxSessions(4, 0), 4);
    assert.strictEqual(media.computeHlsMaxSessions(2, 0), 2);
  });

  test('录制活跃时 base 变小，但始终保留至少 2 路观看', () => {
    assert.strictEqual(media.computeHlsMaxSessions(12, 1), 11);
    assert.strictEqual(media.computeHlsMaxSessions(12, 5), 7);
    assert.strictEqual(media.computeHlsMaxSessions(12, 10), 2);
    assert.strictEqual(media.computeHlsMaxSessions(12, 100), 2);
    assert.strictEqual(media.computeHlsMaxSessions(4, 1), 3);
    assert.strictEqual(media.computeHlsMaxSessions(4, 2), 2);
    assert.strictEqual(media.computeHlsMaxSessions(4, 99), 2);
  });

  test('结果永不超过 base，也不低于 min(base, 2)', () => {
    for (const base of [1, 2, 3, 4, 8, 12, 16]) {
      for (const active of [0, 1, 2, 3, 5, 9, 20]) {
        const got = media.computeHlsMaxSessions(base, active);
        assert.ok(got <= base, `base=${base} active=${active} 得 ${got} 不应超过 base`);
        assert.ok(got >= Math.min(base, 2), `base=${base} active=${active} 得 ${got} 不应低于 min(base,2)`);
        if (active === 0) assert.strictEqual(got, base);
      }
    }
  });
});

describe('setActiveRecordingCount（状态归一与调度通知）', () => {
  test('初始为 0；正常值写入后读出更新', () => {
    assert.strictEqual(media.getActiveRecordingCount(), 0);
    assert.strictEqual(media.setActiveRecordingCount(3), 3);
    assert.strictEqual(media.getActiveRecordingCount(), 3);
    assert.strictEqual(media.setActiveRecordingCount(0), 0);
    assert.strictEqual(media.getActiveRecordingCount(), 0);
  });

  test('负数 / NaN / 非数字 归一为 0 且不抛异常', () => {
    assert.strictEqual(media.setActiveRecordingCount(2), 2);
    for (const bad of [-1, -999, NaN, undefined, null, 'abc', Infinity, -Infinity, {}]) {
      assert.doesNotThrow(() => media.setActiveRecordingCount(bad), `传入 ${String(bad)} 不应抛异常`);
      assert.strictEqual(media.getActiveRecordingCount(), 0, `传入 ${String(bad)} 应归一为 0`);
    }
  });

  test('小数向下取整、数字字符串按数字处理', () => {
    assert.strictEqual(media.setActiveRecordingCount(2.9), 2);
    assert.strictEqual(media.setActiveRecordingCount('4'), 4);
    assert.strictEqual(media.setActiveRecordingCount('0'), 0);
  });

  test('重复设置同一个值不会抛异常（幂等）', () => {
    assert.strictEqual(media.setActiveRecordingCount(0), 0);
    assert.doesNotThrow(() => media.setActiveRecordingCount(0));
    assert.strictEqual(media.getActiveRecordingCount(), 0);
  });

  test('低优先级标记存在（Windows 为系统常量，POSIX 为 nice 值 5）', () => {
    assert.strictEqual(typeof media.LOW_PRIORITY_APPLIED, 'number');
    if (process.platform === 'win32') {
      assert.strictEqual(media.LOW_PRIORITY_APPLIED, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } else {
      assert.strictEqual(media.LOW_PRIORITY_APPLIED, 5);
    }
  });
});
