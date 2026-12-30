'use strict';
// P1 配置缓存：mergerConfig 应有 30s 缓存（对齐 bltAppConfig），force 可穿透。
// 独立进程运行（node:test 默认每文件一进程），避免 config 单例串扰。
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let tmp, cfg, mergerCfgPath;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-cfg-'));
  mergerCfgPath = path.join(tmp, 'merger.json');
  fs.writeFileSync(mergerCfgPath, JSON.stringify({ controlPort: 1111, controlPassword: 'a' }));
  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    port: 18099, host: '127.0.0.1',
    merger: { base: 'http://127.0.0.1:1', configPaths: [mergerCfgPath] }
  }));
  process.env.LAN_DASHBOARD_CONFIG = cfgPath;
  cfg = require('../src/config');
});
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

test('mergerConfig 命中缓存（旧：每次重读文件）', () => {
  const a = cfg.mergerConfig();
  assert.ok(a.base.endsWith(':1111'));
  fs.writeFileSync(mergerCfgPath, JSON.stringify({ controlPort: 2222, controlPassword: 'b' }));
  const b = cfg.mergerConfig();
  assert.ok(b.base.endsWith(':1111'), `30s 内应返回缓存 :1111，实际 ${b.base}`);
});

test('force=true 穿透缓存读到新值', () => {
  const c = cfg.mergerConfig(true);
  assert.ok(c.base.endsWith(':2222'), `force 应读到 :2222，实际 ${c.base}`);
});