'use strict';
// 录像库增量索引/缓存扫描回归（Phase 2.2）：
// - 目录 mtime 未变时复用目录级文件元数据缓存，不再逐文件 stat
// - 新增/删除/重命名/合并成品变化能正确更新缓存
// - 正在录制（activeRecordPaths）的目录即使目录 mtime 未变也重新 stat
// - indexMaxAgeMs 兜底过期后能发现原地修改
// - library-index.json 持久化、跨重启复用、损坏/非法版本自动备份重建
// - 静默 idleScanIntervalMs TTL 与活跃录制的刷新语义
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-index-test-'));
const CONFIG_PATH = path.join(tmp, 'config.json');
process.env.LAN_DASHBOARD_CONFIG = CONFIG_PATH;

const BASE_TIME = new Date(2026, 10, 1, 12, 0, 0, 0).getTime();

function baseConfig() {
  return {
    blt: { base: 'http://127.0.0.1:1', appConfigPath: path.join(tmp, 'appConfig.json'), timeoutMs: 1000 },
    recordRoots: [path.join(tmp, 'record', 'DouYin')],
    mergedDir: path.join(tmp, 'merged'),
    cacheDir: path.join(tmp, 'cache'),
    scanIntervalMs: 5,
    idleScanIntervalMs: 60000,
    indexMaxAgeMs: 300000,
    sessionGapMs: 30 * 60 * 1000
  };
}
fs.writeFileSync(CONFIG_PATH, JSON.stringify(baseConfig()));

const cfg = require('../src/config');
const { normPath } = require('../src/util');
const libraryPath = require.resolve('../src/library');

let currentLib = null;
function freshLibrary() {
  if (currentLib && typeof currentLib.closeWatchers === 'function') currentLib.closeWatchers();
  delete require.cache[libraryPath];
  currentLib = require('../src/library');
  return currentLib;
}

function setupEnv(name, extra = {}) {
  const base = path.join(tmp, name);
  const root = path.join(base, 'record', 'DouYin');
  const owner = path.join(root, '测试主播');
  const merged = path.join(base, 'merged');
  const cache = path.join(base, 'cache');
  fs.mkdirSync(owner, { recursive: true });
  fs.mkdirSync(merged, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...baseConfig(), recordRoots: [root], mergedDir: merged, cacheDir: cache, ...extra }));
  cfg.reload();
  return { base, root, owner, merged, cache, lib: freshLibrary() };
}

function sessionFileName(i, ext = '.mp4', title = '测试标题') {
  const d = new Date(BASE_TIME + i * 31 * 60 * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}-000 ${title}${i}${ext}`;
}

function mergedFileName(i) {
  const d = new Date(BASE_TIME + i * 31 * 60 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `合集${i}_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.mp4`;
}

function writeVideo(dir, i, content, ext = '.mp4', title = '测试标题') {
  const name = sessionFileName(i, ext, title);
  const full = path.join(dir, name);
  fs.writeFileSync(full, content);
  const t = new Date(BASE_TIME + i * 31 * 60 * 1000 + 5000);
  fs.utimesSync(full, t, t);
  return { name, path: full };
}

let bumpSeq = 0;
// 人为推进目录 mtime，避免文件系统时间戳精度导致“新增/删除后目录 mtime 恰好没变”
function bumpDir(dir) {
  bumpSeq++;
  const t = new Date(Date.now() + bumpSeq * 2000);
  fs.utimesSync(dir, t, t);
  return t.getTime();
}

// 把目录 mtime 固定到整秒（可被 utimes 精确还原），用来构造“目录 mtime 完全未变”的场景
function pinDirMtime(dir, sec = 10) {
  const t = new Date(2026, 0, 1, 0, 0, sec, 0);
  fs.utimesSync(dir, t, t);
  return t;
}

after(() => {
  try {
    if (currentLib && typeof currentLib.closeWatchers === 'function') currentLib.closeWatchers();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (e) {
    /* ignore */
  }
});

test('目录未变化时二次扫描复用缓存；索引落盘且重启后仍可复用', async () => {
  const { owner, cache, lib } = setupEnv('reuse');
  const a = writeVideo(owner, 0, 'aaaa');
  writeVideo(owner, 1, 'bbbbbb');

  await lib.refresh(new Set(), true);
  assert.strictEqual(lib.scanStats().fileStats, 2);
  assert.strictEqual(lib.queryPage({}).total, 2);

  const indexFile = path.join(cache, 'library-index.json');
  assert.ok(fs.existsSync(indexFile), '首次扫描应写出索引文件');
  const idx = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  assert.strictEqual(idx.version, 1);
  assert.ok(idx.updatedAt > 0);
  const entry = idx.dirs[normPath(owner)];
  assert.ok(entry, '索引应包含 owner 目录条目');
  assert.strictEqual(entry.files.length, 2);

  await lib.refresh(new Set(), true);
  const m2 = lib.scanStats();
  assert.strictEqual(m2.fileStats, 0, '目录 mtime 未变时不应再逐个 stat 文件');
  assert.ok(m2.cacheHits >= 1);
  assert.strictEqual(lib.queryPage({}).total, 2);
  const s = lib.queryPage({}).list.find((x) => x.files.some((f) => f.name === a.name));
  assert.ok(s && s.files.every((f) => f.size > 0));

  // 模拟进程重启：重新加载模块，仅靠磁盘索引复用目录元数据
  const lib2 = freshLibrary();
  await lib2.refresh(new Set(), true);
  const m3 = lib2.scanStats();
  assert.strictEqual(m3.fileStats, 0, '重启后目录 mtime 与索引一致时应复用持久化元数据');
  assert.strictEqual(lib2.queryPage({}).total, 2);
});

test('目录内新增、删除、重命名文件后扫描正确更新，删除项从持久化索引清理', async () => {
  const { owner, lib } = setupEnv('changes');
  const f0 = writeVideo(owner, 0, 'aaaa');
  const f1 = writeVideo(owner, 1, 'bbbb');
  await lib.refresh(new Set(), true);
  assert.strictEqual(lib.queryPage({}).total, 2);
  assert.strictEqual(lib.scanStats().fileStats, 2);

  // 新增文件
  const writes0 = lib.scanStats().indexWrites;
  writeVideo(owner, 2, 'cccccc');
  bumpDir(owner);
  await lib.refresh(new Set(), true);
  let st = lib.scanStats();
  assert.strictEqual(st.cacheMisses, 1);
  assert.strictEqual(st.fileStats, 3);
  assert.strictEqual(lib.queryPage({}).total, 3);
  // 索引变化后 30s 内节流写盘：内存脏标记置位但暂不重复写文件
  assert.strictEqual(st.indexWrites, writes0);
  assert.strictEqual(st.indexDirty, true);

  // 删除文件
  fs.unlinkSync(f1.path);
  bumpDir(owner);
  await lib.refresh(new Set(), true);
  let list = lib.queryPage({}).list;
  assert.strictEqual(list.length, 2);
  assert.ok(!list.some((s) => s.files.some((f) => f.name === f1.name)));
  await lib.flushIndex();
  assert.ok(lib.scanStats().indexWrites > writes0, '强制 flush 应把节流期间的变更写盘');
  const idx = JSON.parse(fs.readFileSync(lib.scanStats().indexPath, 'utf8'));
  const names = idx.dirs[normPath(owner)].files.map((f) => f.name);
  assert.strictEqual(names.length, 2);
  assert.ok(!names.includes(f1.name), '已删除文件应从持久化索引移除');

  // 重命名文件（换标题/时间后场次 id 变化）
  const newName = sessionFileName(5, '.mp4', '改名字');
  fs.renameSync(f0.path, path.join(owner, newName));
  bumpDir(owner);
  await lib.refresh(new Set(), true);
  list = lib.queryPage({}).list;
  assert.strictEqual(list.length, 2);
  assert.ok(list.some((s) => s.files.some((f) => f.name === newName)));
  assert.ok(!list.some((s) => s.files.some((f) => f.name === f0.name)));
});

test('正在录制的文件即使目录 mtime 未变也会重新 stat 得到新大小', async () => {
  // 关掉目录监听，单独验证「目录 mtime 缓存 + activeRecordPaths 绕过」这条路径
  const { owner, lib } = setupEnv('active', { indexWatch: false });
  const f = writeVideo(owner, 0, 'aaaa', '.flv');
  pinDirMtime(owner, 10);
  await lib.refresh(new Set(), true);
  assert.strictEqual(lib.queryPage({}).list[0].files[0].size, 4);

  fs.appendFileSync(f.path, 'bbbbb');
  pinDirMtime(owner, 10); // 模拟 Windows 上录制增长但不改目录 mtime

  // 没有活跃录制：目录 mtime 未变，复用缓存
  await lib.refresh(new Set(), true);
  assert.strictEqual(lib.scanStats().fileStats, 0);
  assert.strictEqual(lib.queryPage({}).list[0].files[0].size, 4);

  // 有活跃录制：绕过缓存重新 stat
  await lib.refresh(new Set([normPath(f.path)]), true);
  assert.strictEqual(lib.scanStats().fileStats, 1);
  const list = lib.queryPage({}).list;
  assert.strictEqual(list[0].files[0].size, 9);
  assert.strictEqual(list[0].recording, true);
  assert.strictEqual(lib.getById(list[0].id).recordingFile, f.path);
});

test('目录监听：原地修改文件/改 mtime（目录 mtime 不变）时缓存失效并重新 stat', async () => {
  const { owner, lib } = setupEnv('watch');
  const f = writeVideo(owner, 0, 'aaaa', '.flv');
  pinDirMtime(owner, 10);
  await lib.refresh(new Set(), true);
  assert.ok(lib.scanStats().watchedDirs >= 1, '应为 owner 目录挂上监听');

  fs.appendFileSync(f.path, 'bb');
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(f.path, t, t); // 模拟录制中 mtime 前进
  pinDirMtime(owner, 10); // 目录 mtime 保持完全不变
  await new Promise((r) => setTimeout(r, 200)); // 等 fs.watch 事件到达
  await lib.refresh(new Set(), true);
  assert.strictEqual(lib.scanStats().fileStats, 1, 'watcher 失效后应重新 stat');
  assert.strictEqual(lib.queryPage({}).list[0].files[0].size, 6);
});

test('目录 mtime 未变但超过 indexMaxAgeMs 兜底有效期后重新 stat 检测到文件变化', async () => {
  const { owner, lib } = setupEnv('ttl', { indexMaxAgeMs: 80, indexWatch: false });
  const f = writeVideo(owner, 0, 'aaaa', '.flv');
  pinDirMtime(owner, 10);
  await lib.refresh(new Set(), true);
  fs.appendFileSync(f.path, 'zz');
  pinDirMtime(owner, 10);
  await new Promise((r) => setTimeout(r, 130));
  await lib.refresh(new Set(), true);
  assert.strictEqual(lib.scanStats().fileStats, 1);
  assert.strictEqual(lib.queryPage({}).list[0].files[0].size, 6);
});

test('合并成品目录的新增/删除同样走增量缓存', async () => {
  const { merged, lib } = setupEnv('merged');
  const m0 = mergedFileName(0);
  const p0 = path.join(merged, m0);
  fs.writeFileSync(p0, 'mv0');
  fs.utimesSync(p0, new Date(BASE_TIME), new Date(BASE_TIME));

  await lib.refresh(new Set(), true);
  let list = lib.queryPage({}).list;
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].kind, 'merged');
  assert.strictEqual(lib.scanStats().fileStats, 1);

  await lib.refresh(new Set(), true);
  assert.strictEqual(lib.scanStats().fileStats, 0);
  assert.strictEqual(lib.queryPage({}).total, 1);

  const m1 = mergedFileName(1);
  const p1 = path.join(merged, m1);
  fs.writeFileSync(p1, 'mv1');
  fs.utimesSync(p1, new Date(BASE_TIME + 31 * 60 * 1000), new Date(BASE_TIME + 31 * 60 * 1000));
  bumpDir(merged);
  await lib.refresh(new Set(), true);
  assert.strictEqual(lib.scanStats().cacheMisses, 1);
  list = lib.queryPage({}).list;
  assert.strictEqual(list.length, 2);
  assert.ok(list.some((s) => s.files[0].name === m1));

  fs.unlinkSync(p0);
  bumpDir(merged);
  await lib.refresh(new Set(), true);
  list = lib.queryPage({}).list;
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].files[0].name, m1);
});

test('索引文件缺失/损坏/版本非法时自动备份重建且不抛异常', async () => {
  // 缺失索引：全新 cacheDir
  const a = setupEnv('index-missing');
  writeVideo(a.owner, 0, 'aaaa');
  await a.lib.refresh(new Set(), true);
  assert.strictEqual(a.lib.queryPage({}).total, 1);
  assert.ok(fs.existsSync(path.join(a.cache, 'library-index.json')));

  // 损坏 JSON
  const b = setupEnv('index-corrupt');
  writeVideo(b.owner, 0, 'bbbb');
  fs.mkdirSync(b.cache, { recursive: true });
  fs.writeFileSync(path.join(b.cache, 'library-index.json'), '{ this is not json', 'utf8');
  await b.lib.refresh(new Set(), true);
  assert.strictEqual(b.lib.queryPage({}).total, 1);
  assert.strictEqual(b.lib.scanStats().fileStats, 1);
  assert.strictEqual(fs.readdirSync(b.cache).filter((n) => n.includes('.corrupt-')).length, 1, '损坏索引应备份');
  const rebuilt = JSON.parse(fs.readFileSync(path.join(b.cache, 'library-index.json'), 'utf8'));
  assert.strictEqual(rebuilt.version, 1);
  assert.strictEqual(rebuilt.dirs[normPath(b.owner)].files.length, 1);

  // 非法版本号
  const c = setupEnv('index-version');
  writeVideo(c.owner, 0, 'cccc');
  fs.mkdirSync(c.cache, { recursive: true });
  fs.writeFileSync(path.join(c.cache, 'library-index.json'), JSON.stringify({ version: 999, updatedAt: 1, dirs: {} }), 'utf8');
  await c.lib.refresh(new Set(), true);
  assert.strictEqual(c.lib.queryPage({}).total, 1);
  assert.ok(fs.readdirSync(c.cache).some((n) => n.includes('.corrupt-')));
});

test('静默模式使用 idleScanIntervalMs TTL，有活跃录制时按 scanIntervalMs 刷新', async () => {
  const { owner, lib } = setupEnv('idle', { scanIntervalMs: 30, idleScanIntervalMs: 60000 });
  const f = writeVideo(owner, 0, 'aaaa', '.flv');
  await lib.refresh(new Set(), true);
  const at1 = lib.cache.at;
  await new Promise((r) => setTimeout(r, 80));

  // 静默（idle=true）：不足 idleScanIntervalMs，直接复用缓存
  const c1 = await lib.refresh(new Set(), false, { idle: true });
  assert.strictEqual(c1.at, at1);

  // 非静默（有活跃录制或请求路径）：超过 scanIntervalMs 即重扫
  const c2 = await lib.refresh(new Set(), false, { idle: false });
  assert.ok(c2.at > at1);

  // 录制中 -> 停止：切回静默时强制补扫一轮清掉录制标记，之后才真正跳过
  await lib.refresh(new Set([normPath(f.path)]), true);
  assert.strictEqual(lib.cache.hadActive, true);
  const c3 = await lib.refresh(new Set(), false, { idle: true });
  assert.strictEqual(c3.hadActive, false);
  assert.strictEqual(lib.queryPage({}).list[0].recording, false);
});

test('/api/videos 仍能及时反映新增文件（缓存不阻断刷新）', async () => {
  const h = require('./helpers');
  const d = await h.startDashboard({ fileCount: 1 });
  try {
    let j = JSON.parse((await d.api('/api/videos')).body);
    assert.strictEqual(j.total, 1);

    const name = h.sessionFileName(1);
    const full = path.join(d.ownerDir, name);
    fs.writeFileSync(full, 'new-content');
    const t = new Date(2026, 10, 1, 12, 0, 0, 0);
    t.setTime(t.getTime() + 31 * 60 * 1000 + 5000);
    fs.utimesSync(full, t, t);
    bumpDir(d.ownerDir);

    j = JSON.parse((await d.api('/api/videos?force=1')).body);
    assert.ok(j.total >= 2, `应检测到新增文件，实际 total=${j.total}`);
    assert.ok(j.list.some((s) => s.files.some((f) => f.name === name)));
  } finally {
    await d.stop();
  }
});
