'use strict';
// 配置损坏：必须先备份原文件，再用默认配置继续运行，不能静默覆盖。
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-corrupt-'));
const cfgPath = path.join(tmp, 'config.json');
const broken = '{ "port": 9090, broken json';
fs.writeFileSync(cfgPath, broken, 'utf8');
process.env.RECORDING_CONSOLE_CONFIG = cfgPath;
const config = require('../src/config');

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('损坏的 config.json 先备份再回退默认值', () => {
  const c = config.get();
  assert.strictEqual(c.port, 8080, '应回退默认端口');
  const backups = fs.readdirSync(tmp).filter((n) => n.startsWith('config.json.corrupt-') && n.endsWith('.bak'));
  assert.strictEqual(backups.length, 1, `应生成 1 份备份，实际 ${backups}`);
  assert.strictEqual(fs.readFileSync(path.join(tmp, backups[0]), 'utf8'), broken, '备份内容应与原文件完全一致');
  const rewritten = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.strictEqual(rewritten.port, 8080, '回写后的配置应是合法默认配置');
});
