'use strict';
// 暂停监控后的头像/名字缓存：非空值持久化，空值不能擦掉已有值，重载后仍可读取。
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-roommeta-'));
process.env.RECORDING_CONSOLE_CONFIG = path.join(tmp, 'config.json');
const roomMeta = require('../src/roomMeta');

after(() => {
  roomMeta.flush();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('remember 只写非空字段，空值不会覆盖旧值', () => {
  roomMeta.remember('DouYin', '123', { owner: '主播A', avatar: 'https://example/a.jpg' });
  roomMeta.remember('DouYin', '123', { owner: '', avatar: '' });
  assert.deepStrictEqual(roomMeta.get('DouYin', '123'), { owner: '主播A', avatar: 'https://example/a.jpg' });
});

test('flush 后落盘，重新加载模块仍能读到', () => {
  roomMeta.flush();
  const file = path.join(tmp, 'room-meta.json');
  assert.ok(fs.existsSync(file), '应生成 room-meta.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(saved['DouYin|123'].owner, '主播A');
  const resolved = require.resolve('../src/roomMeta');
  delete require.cache[resolved];
  const fresh = require('../src/roomMeta');
  assert.deepStrictEqual(fresh.get('DouYin', '123'), { owner: '主播A', avatar: 'https://example/a.jpg' });
});
