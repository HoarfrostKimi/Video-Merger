'use strict';
// MP4 缓存容量上限（含当前版本）回归测试。
// 本文件由 node --test 在独立子进程中执行：在 require config/media 之前先把
// RECORDING_CONSOLE_CONFIG 指向临时配置、cacheDir 指向系统临时目录，
// 绝不读写真实的 recording-console/cache 或 config.json。
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Writable } = require('stream');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-mp4-cap-'));
const cacheDir = path.join(tmpRoot, 'cache');
const mp4Dir = path.join(cacheDir, 'mp4');
const cfgPath = path.join(tmpRoot, 'config.json');
fs.mkdirSync(mp4Dir, { recursive: true });
fs.writeFileSync(
  cfgPath,
  JSON.stringify({
    cacheDir,
    cache: { mp4MaxBytes: 100 },
    remuxConcurrency: 1,
    // 指向临时路径，避免测试过程中任何代码误读真实机器配置
    engine: { base: 'http://127.0.0.1:1', timeoutMs: 1000 },
    merger: { base: 'http://127.0.0.1:1', configPaths: [path.join(tmpRoot, 'merger-config.json')] }
  }),
  'utf8'
);
process.env.RECORDING_CONSOLE_CONFIG = cfgPath;

const cfg = require('../src/config');
const media = require('../src/media');
const h = require('./helpers');
const ff = h.findFfmpeg();

const OLD_MIN = (minutes) => new Date(Date.now() - minutes * 60 * 1000);

function assertIsolated() {
  const c = cfg.get();
  assert.strictEqual(path.resolve(c.cacheDir), path.resolve(cacheDir), '测试必须使用临时 cacheDir');
  assert.ok(path.resolve(c.cacheDir).startsWith(path.resolve(tmpRoot) + path.sep), 'cacheDir 必须在临时目录内');
  assert.ok(!path.resolve(c.cacheDir).startsWith(path.resolve(__dirname, '..', 'cache')), '绝不能触碰真实 cache');
}

function setMax(bytes) {
  cfg.get().cache.mp4MaxBytes = bytes;
}

function writeMp4(name, size, mtime) {
  const full = path.join(mp4Dir, name);
  fs.writeFileSync(full, Buffer.alloc(size, 0x61));
  if (mtime) fs.utimesSync(full, mtime, mtime);
  return full;
}

function writeTextFile(name, body, mtime) {
  const full = path.join(mp4Dir, name);
  fs.writeFileSync(full, body, 'utf8');
  if (mtime) fs.utimesSync(full, mtime, mtime);
  return full;
}

function writeMeta(id, meta, mtime) {
  return writeTextFile(`${id}.json`, JSON.stringify(meta), mtime);
}

function exists(name) {
  return fs.existsSync(path.join(mp4Dir, name));
}

// 最小响应对象：真实调用 media.sendFile 登记「最近被取用」时间，不经过网络
class MockRes extends Writable {
  constructor() {
    super();
    this.chunks = [];
    this.statusCode = 0;
    this.headers = {};
  }
  writeHead(code, headers) {
    this.statusCode = code;
    this.headers = headers || {};
    return this;
  }
  _write(chunk, enc, cb) {
    this.chunks.push(Buffer.from(chunk));
    cb();
  }
}

function sendFileOnce(file) {
  return new Promise((resolve, reject) => {
    const res = new MockRes();
    res.on('finish', () => resolve(res));
    res.on('error', reject);
    const req = { method: 'GET', headers: {} };
    media.sendFile(req, res, file, { contentType: 'video/mp4' }).catch(reject);
  });
}

function cleanMp4Dir() {
  for (const name of fs.readdirSync(mp4Dir)) {
    fs.rmSync(path.join(mp4Dir, name), { recursive: true, force: true });
  }
}

describe('MP4 缓存容量上限（含当前版本）', () => {
  before(() => {
    assertIsolated();
    // 仅活跃转封装用例需要 ffmpeg：把路径写进临时运行时配置的 ffmpegPath/ffprobePath，绝不读真实机器配置
    const runtime = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    delete runtime.ffmpegPath;
    delete runtime.ffprobePath;
    if (ff) {
      runtime.ffmpegPath = ff.ffmpeg;
      if (ff.ffprobe) runtime.ffprobePath = ff.ffprobe;
    }
    fs.writeFileSync(cfgPath, JSON.stringify(runtime), 'utf8');
    cfg.reload();
  });

  beforeEach(() => {
    assertIsolated();
    cleanMp4Dir();
    setMax(100);
  });

  test('隔离校验：配置与缓存目录均为临时路径', () => {
    assertIsolated();
    const c = cfg.get();
    assert.notStrictEqual(path.resolve(c.cacheDir), path.resolve(__dirname, '..', 'cache'));
  });

  test('当前版本超过 10 分钟宽限期且超限时会被淘汰，并清理对应 meta', async () => {
    const id = 'a1b2c3d4e5f60718';
    const cur = `${id}-m1abcd.mp4`;
    writeMp4(cur, 60, OLD_MIN(30));
    writeMeta(id, { sig: 'sig-a', size: 60, at: Date.now(), file: cur }, OLD_MIN(30));
    setMax(20);

    const r = await media.cleanupMp4Cache();

    assert.deepStrictEqual(r, { removed: 1, keptBytes: 0 });
    assert.strictEqual(exists(cur), false, '超过宽限期的当前版本应被淘汰');
    assert.strictEqual(exists(`${id}.json`), false, '当前版本被删后对应 meta 必须一起清理');
  });

  test('10 分钟宽限期内的当前版本不动，keptBytes 准确', async () => {
    const id = 'b1b2c3d4e5f60718';
    const cur = `${id}-m2abcd.mp4`;
    writeMp4(cur, 60, new Date()); // 刚生成，处于 10 分钟宽限期
    const metaPath = writeMeta(id, { sig: 'sig-b', size: 60, at: Date.now(), file: cur });
    setMax(20);

    const r = await media.cleanupMp4Cache();

    assert.deepStrictEqual(r, { removed: 0, keptBytes: 60 });
    assert.strictEqual(exists(cur), true, '10 分钟内生成的成品不应被删');
    assert.strictEqual(fs.existsSync(metaPath), true, 'meta 应保留');
    assert.strictEqual(JSON.parse(fs.readFileSync(metaPath, 'utf8')).file, cur);
  });

  test('最近被 sendFile 访问的当前版本在保留窗口内不被删（即使 mtime 已过期）', async () => {
    const id = 'c1b2c3d4e5f60718';
    const cur = `${id}-m3abcd.mp4`;
    const full = writeMp4(cur, 60, OLD_MIN(60)); // mtime 远超宽限期，仅靠最近访问保护
    const metaPath = writeMeta(id, { sig: 'sig-c', size: 60, at: Date.now(), file: cur }, OLD_MIN(60));
    setMax(20);

    const res = await sendFileOnce(full);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(Buffer.concat(res.chunks).length, 60, 'sendFile 应正常送出文件内容');
    assert.strictEqual(exists(cur), true);

    const r = await media.cleanupMp4Cache();

    assert.deepStrictEqual(r, { removed: 0, keptBytes: 60 });
    assert.strictEqual(exists(cur), true, '最近被播放器取用的文件在保留窗口内不能删');
    assert.strictEqual(fs.existsSync(metaPath), true, 'meta 应保留');
    assert.strictEqual(JSON.parse(fs.readFileSync(metaPath, 'utf8')).file, cur);
  });

  test('淘汰旧版本时不能误删指向新版本的 meta（legacy 旧版 + 带时间戳旧版）', async () => {
    const id = 'd1b2c3d4e5f60718';
    const legacyOld = `${id}.mp4`; // legacy 固定名旧版
    const versionedOld = `${id}-mold01.mp4`;
    const current = `${id}-mnew01.mp4`;
    writeMp4(legacyOld, 60, OLD_MIN(90));
    writeMp4(versionedOld, 60, OLD_MIN(75));
    writeMp4(current, 60, OLD_MIN(45));
    const metaPath = writeMeta(id, { sig: 'sig-d', size: 60, at: Date.now(), file: current }, OLD_MIN(45));
    setMax(100); // 总 180，超 80：先淘汰两个旧版（共 120），当前版留下

    const r = await media.cleanupMp4Cache();

    assert.deepStrictEqual(r, { removed: 2, keptBytes: 60 });
    assert.strictEqual(exists(legacyOld), false, 'legacy 旧版应被淘汰');
    assert.strictEqual(exists(versionedOld), false, '带时间戳的旧版应被淘汰');
    assert.strictEqual(exists(current), true, '当前版本未超限不应被删');
    assert.strictEqual(fs.existsSync(metaPath), true, '旧版被删绝不能带走指向新版本的 meta');
    assert.strictEqual(JSON.parse(fs.readFileSync(metaPath, 'utf8')).file, current);
  });

  test('仍超限时继续淘汰当前版本并清理 meta（与旧版本一起被清）', async () => {
    const id = 'd2b2c3d4e5f60718';
    const legacyOld = `${id}.mp4`;
    const versionedOld = `${id}-mold02.mp4`;
    const current = `${id}-mnew02.mp4`;
    writeMp4(legacyOld, 60, OLD_MIN(90));
    writeMp4(versionedOld, 60, OLD_MIN(75));
    writeMp4(current, 60, OLD_MIN(45));
    writeMeta(id, { sig: 'sig-d2', size: 60, at: Date.now(), file: current }, OLD_MIN(45));
    setMax(20); // 总 180，超 160：三个最终成品全部淘汰

    const r = await media.cleanupMp4Cache();

    assert.deepStrictEqual(r, { removed: 3, keptBytes: 0 });
    assert.strictEqual(exists(legacyOld), false);
    assert.strictEqual(exists(versionedOld), false);
    assert.strictEqual(exists(current), false, '容量仍超限时当前版本也要能被淘汰');
    assert.strictEqual(exists(`${id}.json`), false, '当前版本被删时 meta 必须清理');
  });

  test('LRU：最久未使用的成品先淘汰，只清理被淘汰版本的 meta', async () => {
    const idOld = 'e1b2c3d4e5f60718';
    const idNew = 'e2b2c3d4e5f60718';
    const oldFile = `${idOld}-m1abcd.mp4`;
    const newFile = `${idNew}-m2abcd.mp4`;
    writeMp4(oldFile, 60, OLD_MIN(90));
    writeMp4(newFile, 60, OLD_MIN(30));
    writeMeta(idOld, { sig: 'sig-e1', size: 60, at: Date.now(), file: oldFile }, OLD_MIN(90));
    writeMeta(idNew, { sig: 'sig-e2', size: 60, at: Date.now(), file: newFile }, OLD_MIN(30));
    setMax(100); // 总 120，超 20：只淘汰更旧的 oldFile

    const r = await media.cleanupMp4Cache();

    assert.deepStrictEqual(r, { removed: 1, keptBytes: 60 });
    assert.strictEqual(exists(oldFile), false, '更久未使用的成品应先被淘汰');
    assert.strictEqual(exists(`${idOld}.json`), false, '被淘汰当前版本的 meta 应清理');
    assert.strictEqual(exists(newFile), true, '较新的成品应保留');
    assert.strictEqual(exists(`${idNew}.json`), true, '保留版本的 meta 不应受影响');
  });

  test('半成品/列表文件：超过一小时清理，新的保留，且不计入成品容量', async () => {
    const id = 'f1b2c3d4e5f60718';
    const keepId = 'f2b2c3d4e5f60718';
    const cur = `${id}-m1abcd.mp4`;
    writeMp4(cur, 60, OLD_MIN(30));
    writeMeta(id, { sig: 'sig-f', size: 60, at: Date.now(), file: cur }, OLD_MIN(30));
    // 90 分钟前的半成品/列表/归一化中间产物：应被当垃圾清掉
    const stalePart = `${id}.m4abcd.part.mp4`;
    const staleTxt = `${id}.txt`;
    const staleNorm = `${id}.n0.m6abcd.mp4`;
    writeMp4(stalePart, 30, OLD_MIN(90));
    writeTextFile(staleTxt, 'file list', OLD_MIN(90));
    writeMp4(staleNorm, 40, OLD_MIN(90));
    // 新生成的半成品/列表：不能碰
    const freshPart = `${keepId}.m5abcd.part.mp4`;
    const freshTxt = `${keepId}.txt`;
    writeMp4(freshPart, 100, new Date());
    writeTextFile(freshTxt, 'file list', new Date());
    setMax(100); // 成品只有 60 字节（<=100）；新半成品 100 字节不得计入容量

    const r = await media.cleanupMp4Cache();

    assert.deepStrictEqual(r, { removed: 0, keptBytes: 60 });
    assert.strictEqual(exists(stalePart), false, '超过一小时的半成品应清理');
    assert.strictEqual(exists(staleTxt), false, '超过一小时的列表文件应清理');
    assert.strictEqual(exists(staleNorm), false, '超过一小时的归一化中间产物应清理');
    assert.strictEqual(exists(freshPart), true, '新半成品不应被删');
    assert.strictEqual(exists(freshTxt), true, '新列表文件不应被删');
    assert.strictEqual(exists(cur), true);
    assert.strictEqual(exists(`${id}.json`), true);
  });

  test('正在转封装/排队中的场次文件不被容量清理，但仍计入容量（其他文件先淘汰）', { skip: ff ? false : '本机没有 ffmpeg，跳过活跃转封装保护用例' }, async () => {
    const mediaDir = path.join(tmpRoot, 'media');
    fs.mkdirSync(mediaDir, { recursive: true });
    const flv = path.join(mediaDir, 'small.flv');
    await h.runFfmpeg(ff.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '10',
      '-c:a', 'aac', '-f', 'flv', flv
    ]);
    const st = fs.statSync(flv);
    const mkSession = (id, name) => ({ id, files: [{ name, size: st.size, mtimeMs: st.mtimeMs, path: flv }], totalSize: st.size });
    const idA = 'a1a1a1a1a1a1a1a1'; // 先跑，占住唯一转封装并发位
    const idB = 'b2b2b2b2b2b2b2b2'; // 排队中
    const idC = 'c3c3c3c3c3c3c3c3'; // 普通旧缓存，可淘汰
    writeMp4(`${idB}.mp4`, 60, OLD_MIN(60));
    writeMp4(`${idB}-mold.mp4`, 60, OLD_MIN(60));
    const cFile = writeMp4(`${idC}-mold.mp4`, 60, OLD_MIN(60));
    setMax(100); // B 的 120 字节受保护但仍计入总量 → 先淘汰 C 的 60 字节

    media.enqueueRemux(mkSession(idA, 'a.flv'));
    media.enqueueRemux(mkSession(idB, 'b.flv'));
    try {
      assert.strictEqual(media.remuxJob(idA).status, 'running', '第一个场次应正在转封装');
      assert.strictEqual(media.remuxJob(idB).status, 'queued', '第二个场次应排队中');

      const r = await media.cleanupMp4Cache();

      assert.strictEqual(r.removed, 1, '只能淘汰不受保护的那个文件');
      assert.ok(r.keptBytes >= 120, `受保护的 B 场次文件仍应计入 keptBytes，实际 ${r.keptBytes}`);
      assert.strictEqual(exists(`${idB}.mp4`), true, '排队场次的 legacy 旧版不能被删');
      assert.strictEqual(exists(`${idB}-mold.mp4`), true, '排队场次的带时间戳旧版不能被删');
      assert.strictEqual(fs.existsSync(cFile), false, '非活跃场次的旧文件应被淘汰');

      // 等两个后台转封装收尾，避免测试目录被提前删掉；B 完成后 pruneOldVersions 才会清它的旧版
      await h.waitFor(async () => {
        const ja = media.remuxJob(idA);
        const jb = media.remuxJob(idB);
        const idle = (j) => !j || (j.status !== 'running' && j.status !== 'queued');
        return idle(ja) && idle(jb);
      }, 60000, 200);
      assert.strictEqual(media.remuxJob(idA).status, 'done', `A 转封装失败：${media.remuxJob(idA).error}`);
      assert.strictEqual(media.remuxJob(idB).status, 'done', `B 转封装失败：${media.remuxJob(idB).error}`);
    } finally {
      // 无论断言成败都让后台转封装彻底收尾，避免子进程/临时文件残留到后续用例或 teardown
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        const idle = (j) => !j || (j.status !== 'running' && j.status !== 'queued');
        if (idle(media.remuxJob(idA)) && idle(media.remuxJob(idB))) break;
        media.shutdownAll();
        await h.sleep(100);
      }
      media.shutdownAll();
    }
  });

  test('并发调用复用同一次清理结果，不返回不准的 keptBytes', async () => {
    const id = 'g1b2c3d4e5f60718';
    const cur = `${id}-m1abcd.mp4`;
    writeMp4(cur, 60, OLD_MIN(30));
    writeMeta(id, { sig: 'sig-g', size: 60, at: Date.now(), file: cur }, OLD_MIN(30));
    setMax(20);

    const [r1, r2] = await Promise.all([media.cleanupMp4Cache(), media.cleanupMp4Cache()]);

    assert.deepStrictEqual(r1, { removed: 1, keptBytes: 0 });
    assert.deepStrictEqual(r2, r1);
    assert.strictEqual(exists(cur), false);
    assert.strictEqual(exists(`${id}.json`), false);
  });
});

after(() => {
  try {
    media.shutdownAll();
  } catch (e) {
    /* ignore */
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
