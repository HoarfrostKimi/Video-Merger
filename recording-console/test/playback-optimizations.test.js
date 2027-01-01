'use strict';
// 回放优化回归：分段秒开清单、缓存设置白名单/钳制、预览缓存统计与一键清理。
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-playback-opt-'));
const cfgPath = path.join(tmp, 'config.json');
const cacheDir = path.join(tmp, 'cache');
process.env.RECORDING_CONSOLE_CONFIG = cfgPath;
const cfg = require('../src/config');
const playbackApi = require('../src/playbackApi');
const media = require('../src/media');

before(() => {
  fs.mkdirSync(path.join(cacheDir, 'mp4'), { recursive: true });
  fs.mkdirSync(path.join(cacheDir, 'thumbs'), { recursive: true });
  fs.mkdirSync(path.join(cacheDir, 'hls', 'follow-old'), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ cacheDir }), 'utf8');
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('buildSegmentPlaylist（分段秒开清单）', () => {
  test('按序返回每段 URL / 封装类型 / 时长，累计总时长', async () => {
    const session = {
      id: 'sess-1',
      startMs: 1700000000000,
      files: [
        { path: 'D:/rec/a.flv', name: 'a.flv', size: 100, startMs: 1700000000000 },
        { path: 'D:/rec/b.ts', name: 'b.ts', size: 200, startMs: 1700000090000 },
        { path: 'D:/rec/c.mp4', name: 'c.mp4', size: 300, startMs: 1700000180000 },
      ],
    };
    const probe = async (p) => {
      if (p.endsWith('a.flv')) return { ok: true, duration: 90.2 };
      if (p.endsWith('b.ts')) return { ok: true, duration: 60 };
      if (p.endsWith('c.mp4')) return { ok: true, duration: 30 };
      return { ok: false };
    };
    const list = await playbackApi.buildSegmentPlaylist(session, probe);
    assert.strictEqual(list.mode, 'segments');
    assert.strictEqual(list.segments.length, 3);
    assert.strictEqual(list.totalSec, 180.2);
    assert.strictEqual(list.durationKnown, true);
    assert.deepStrictEqual(list.segments.map((s) => s.container), ['flv', 'mpegts', 'mp4']);
    assert.strictEqual(list.segments[1].url, '/media/raw/sess-1?file=1');
    assert.strictEqual(list.segments[2].startMs, 1700000180000);
  });

  test('部分分段探测失败时 durationKnown=false，不抛出且其余时长仍可用', async () => {
    const session = {
      id: 'sess-2',
      files: [{ path: 'a.flv', name: 'a.flv', size: 10 }, { path: 'b.flv', name: 'b.flv', size: 20 }],
    };
    const list = await playbackApi.buildSegmentPlaylist(session, async (p) => p === 'a.flv' ? { duration: 12 } : null);
    assert.strictEqual(list.durationKnown, false);
    assert.strictEqual(list.totalSec, null);
    assert.strictEqual(list.segments[0].durationSec, 12);
    assert.strictEqual(list.segments[1].durationSec, null);
  });

  test('空场次返回 null', async () => {
    assert.strictEqual(await playbackApi.buildSegmentPlaylist({ id: 'x', files: [] }, async () => null), null);
  });

  test('过滤 0.x 秒的断流碎片段，保留原始 index；全为碎段时不过滤', async () => {
    const session = {
      id: 'sess-3',
      files: [
        { path: 'tiny.flv', name: 'tiny.flv', size: 116 * 1024 },
        { path: 'main.flv', name: 'main.flv', size: 8 * 1024 * 1024 },
      ],
    };
    const probe = async (p) => (p === 'tiny.flv' ? { duration: 0.1 } : { duration: 19.3 });
    const list = await playbackApi.buildSegmentPlaylist(session, probe);
    assert.strictEqual(list.segments.length, 1);
    assert.strictEqual(list.segments[0].index, 1);
    assert.strictEqual(list.segments[0].url, '/media/raw/sess-3?file=1');
    assert.strictEqual(list.totalSec, 19.3);

    const allTiny = {
      id: 'sess-4',
      files: [{ path: 'tiny.flv', name: 'tiny.flv', size: 50 * 1024 }],
    };
    const kept = await playbackApi.buildSegmentPlaylist(allTiny, async () => ({ duration: 0.2 }));
    assert.strictEqual(kept.segments.length, 1, '全是短段时应保留，保证短录制仍能播');
  });
});

describe('回放设置白名单与钳制', () => {
  test('只应用受控字段并钳制范围，忽略目录/端口等敏感键', () => {
    const applied = cfg.updateSettings({
      cache: { mp4MaxBytes: 30 * 1024 * 1024 * 1024 },
      remuxConcurrency: 4,
      hls: { maxSessions: 16, segmentSeconds: 4, listSize: 15 },
      host: '192.168.1.1',
      port: 9999,
      recordRoots: ['C:/evil'],
    });
    assert.strictEqual(applied.cache.mp4MaxBytes, 30 * 1024 * 1024 * 1024);
    assert.strictEqual(applied.remuxConcurrency, 4);
    assert.strictEqual(applied.hls.maxSessions, 16);
    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.strictEqual(saved.host, '0.0.0.0');
    assert.strictEqual(saved.port, 8080);
    assert.deepStrictEqual(saved.recordRoots, ['D:\\抖音', 'D:\\Bilibili']);
    assert.strictEqual(saved.cacheDir, cacheDir);
  });

  test('非法数值回退当前配置，mp4MaxBytes=0 表示不限制', () => {
    const applied = cfg.updateSettings({
      cache: { mp4MaxBytes: 0 },
      remuxConcurrency: 999,
      hls: { maxSessions: -5, segmentSeconds: 'abc' },
    });
    assert.strictEqual(applied.cache.mp4MaxBytes, 0);
    assert.strictEqual(applied.remuxConcurrency, 6);
    assert.strictEqual(applied.hls.maxSessions, 2);
    assert.strictEqual(applied.hls.segmentSeconds, 4);
  });
});

describe('预览缓存统计与一键清理', () => {
  test('统计三个子目录占用，清理只删过期缓存并保留活跃转封装文件', async () => {
    const old = Date.now() - 10 * 60 * 1000;
    const mp4 = path.join(cacheDir, 'mp4');
    const thumbs = path.join(cacheDir, 'thumbs');
    const hls = path.join(cacheDir, 'hls', 'follow-old');
    const stale = path.join(mp4, 's1-old.mp4');
    const active = path.join(mp4, 's2-active.mp4');
    const fresh = path.join(mp4, 's3-fresh.mp4');
    const thumb = path.join(thumbs, 't1.jpg');
    const seg = path.join(hls, 'seg_00000.ts');
    for (const f of [stale, active, fresh, thumb, seg]) fs.writeFileSync(f, '0123456789');
    for (const f of [stale, active, thumb, seg]) fs.utimesSync(f, new Date(old), new Date(old));

    const info = await playbackApi.describeCache(cacheDir, { mp4MaxBytes: 0 });
    assert.strictEqual(info.usage.mp4.count, 3);
    assert.strictEqual(info.usage.totalBytes, 50);

    const result = await playbackApi.clearCache(cacheDir, 'all', { activeRemuxIds: ['s2'], now: Date.now() });
    assert.strictEqual(result.removedCount, 3, '应删除过期成品、缩略图与残留 HLS 分片');
    assert.strictEqual(result.removedBytes, 30);
    assert.ok(fs.existsSync(active), '活跃转封装场次的文件必须保留');
    assert.ok(fs.existsSync(fresh), '最近写入的文件必须保留');
    assert.ok(!fs.existsSync(stale));
    assert.ok(!fs.existsSync(thumb));
    assert.ok(!fs.existsSync(seg));
  });
});

describe('pickNextTailFile（跟录跨段自动续读）', () => {
  test('同一目录出现更新分段时返回新文件；未切段时返回 null', async () => {
    const dir = path.join(tmp, 'tail');
    fs.mkdirSync(dir, { recursive: true });
    const first = path.join(dir, 'part1.flv');
    const second = path.join(dir, 'part2.flv');
    fs.writeFileSync(first, Buffer.alloc(2048, 1));
    fs.utimesSync(first, new Date(Date.now() - 10000), new Date(Date.now() - 10000));
    assert.strictEqual(await media.pickNextTailFile(dir, first), null);

    fs.writeFileSync(second, Buffer.alloc(2048, 2));
    fs.utimesSync(second, new Date(Date.now()), new Date(Date.now()));
    assert.strictEqual(await media.pickNextTailFile(dir, first), second);
    assert.strictEqual(await media.pickNextTailFile(dir, second), null);

    // 0 字节新段尚未写出数据，不能提前切换
    const empty = path.join(dir, 'part3.flv');
    fs.writeFileSync(empty, Buffer.alloc(0));
    assert.strictEqual(await media.pickNextTailFile(dir, second), null);
  });
});
