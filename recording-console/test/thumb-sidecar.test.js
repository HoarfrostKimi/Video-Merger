'use strict';
// 封面预热复用：引擎录制完成时已把封面写进 sidecar.thumb，媒体层 ensureThumb 应直接复用该文件（不再现截 ffmpeg）；
// sidecar 里的封面失效（不存在 / 0 字节）时回退原有按需生成路径，且不抛异常。
// 与 media-scheduling.test.js 一样：在 require config/media 之前先把配置指向临时目录，不读写真实 config.json / cache。
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-thumb-sidecar-'));
const cfgPath = path.join(tmpRoot, 'config.json');
const recordRoot = path.join(tmpRoot, 'record', 'DouYin');
fs.mkdirSync(recordRoot, { recursive: true });
fs.writeFileSync(
  cfgPath,
  JSON.stringify({
    cacheDir: path.join(tmpRoot, 'cache'),
    recordRoots: [recordRoot],
    mergedDir: path.join(tmpRoot, 'merged'),
    scanIntervalMs: 5,
    idleScanIntervalMs: 60000,
    // ffmpeg/ffprobe 指向不存在的可执行文件：需要现截时必然快速失败返回 null，不依赖本机是否装了 ffmpeg
    ffmpegPath: path.join(tmpRoot, 'no-such-ffmpeg.exe'),
    ffprobePath: path.join(tmpRoot, 'no-such-ffprobe.exe'),
    engine: { base: 'http://127.0.0.1:1', timeoutMs: 1000 },
    merger: { base: 'http://127.0.0.1:1', configPaths: [path.join(tmpRoot, 'merger-config.json')] }
  }),
  'utf8'
);
process.env.RECORDING_CONSOLE_CONFIG = cfgPath;

// 最小 JPEG 字节（SOI + APP0 + EOI）：只为满足「存在且非空」，不是可解码图片
const MIN_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

let media;
let library;
before(() => {
  media = require('../src/media');
});
after(() => {
  try {
    if (library && typeof library.closeWatchers === 'function') library.closeWatchers();
  } catch (e) {
    /* ignore */
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('ensureThumb 复用 sidecar 预热的封面', () => {
  test('meta.thumb 指向存在且非空的封面时直接返回该路径（不调用 ffmpeg、不拷贝到 cache）', async () => {
    const thumbFile = path.join(tmpRoot, 'prewarmed.jpg');
    fs.writeFileSync(thumbFile, MIN_JPEG);
    const session = {
      id: 's-thumb',
      files: [{ path: path.join(tmpRoot, 'not-exist.ts') }],
      meta: { thumb: thumbFile }
    };
    const got = await media.ensureThumb(session);
    assert.strictEqual(got, thumbFile, '应直接复用 sidecar 里预热好的封面路径');
    assert.strictEqual(fs.existsSync(path.join(tmpRoot, 'cache', 'thumbs', 's-thumb.jpg')), false, '复用不应产出按需生成的缓存文件');
  });

  test('meta.thumb 指向不存在的文件时不会返回它：回退按需生成，失败返回 null 且不抛异常', async () => {
    const missing = path.join(tmpRoot, 'gone.jpg');
    const session = {
      id: 's-thumb-missing',
      files: [{ path: path.join(tmpRoot, 'not-exist.ts') }],
      meta: { thumb: missing }
    };
    let got;
    await assert.doesNotReject(async () => {
      got = await media.ensureThumb(session);
    });
    assert.notStrictEqual(got, missing, '失效的 sidecar.thumb 不应被返回');
    assert.strictEqual(got, null);
  });

  test('meta.thumb 指向 0 字节坏文件时也不复用', async () => {
    const empty = path.join(tmpRoot, 'empty.jpg');
    fs.writeFileSync(empty, Buffer.alloc(0));
    const session = { id: 's-thumb-empty', files: [{ path: path.join(tmpRoot, 'not-exist.ts') }], meta: { thumb: empty } };
    const got = await media.ensureThumb(session);
    assert.notStrictEqual(got, empty, '0 字节坏图不应被复用');
    assert.strictEqual(got, null);
  });

  test('没有 meta / meta 没有 thumb 时保持原有行为（无文件返回 null）', async () => {
    assert.strictEqual(await media.ensureThumb({ id: 's-thumb-nometa', files: [], meta: null }), null);
    assert.strictEqual(await media.ensureThumb({ id: 's-thumb-nothumb', files: [], meta: { title: 'x' } }), null);
  });
});

describe('sidecar.thumb → library 场次 → ensureThumb 全链路', () => {
  test('library 从 sidecar 读出 thumb，ensureThumb 直接复用该路径', async () => {
    const ownerDir = path.join(recordRoot, '测试主播');
    fs.mkdirSync(ownerDir, { recursive: true });
    const videoName = '2026-11-01 12-00-00-000 封面测试.mp4';
    const videoFile = path.join(ownerDir, videoName);
    fs.writeFileSync(videoFile, Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]));
    const thumbFile = path.join(tmpRoot, 'prewarmed-full.jpg');
    fs.writeFileSync(thumbFile, MIN_JPEG);
    fs.writeFileSync(
      videoFile + '.meta.json',
      JSON.stringify({
        version: 1,
        status: 'completed',
        platform: 'DouYin',
        channelId: '123',
        owner: '测试主播',
        title: '封面测试',
        liveId: 'live-thumb-1',
        liveStartTime: new Date(2026, 10, 1, 12, 0, 0, 0).getTime(),
        recordStartTime: new Date(2026, 10, 1, 12, 0, 0, 0).getTime(),
        recordEndTime: new Date(2026, 10, 1, 12, 30, 0, 0).getTime(),
        durationSec: 1800,
        thumb: thumbFile
      }),
      'utf8'
    );
    library = require('../src/library');
    await library.refresh([], true);
    // query() 返回的是给 API 的精简视图（不含 meta/files.path），内部场次用 getById(id) 取
    const listed = library.query({ owner: '测试主播' });
    assert.ok(listed.length >= 1, '应扫描到场次');
    const session = listed
      .map((d) => library.getById(d.id))
      .find((s) => s && (s.files || []).some((f) => f.path === videoFile));
    assert.ok(session, '应找到刚写入的场次');
    assert.ok(session.meta && typeof session.meta === 'object', 'session.meta 应来自 sidecar');
    assert.strictEqual(session.meta.thumb, thumbFile, 'readSidecarFor 应透出 sidecar.thumb');
    const got = await media.ensureThumb(session);
    assert.strictEqual(got, thumbFile, 'ensureThumb 应直接复用 sidecar 预热的封面');
  });
});
