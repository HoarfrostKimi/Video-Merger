'use strict';
// O-04 统一媒体探测：没有 ffprobe（只装了 ffmpeg）时 probeMedia / probeResolution 回退 ffmpeg -i，
// 有 ffprobe 时保持原行为；坏文件/缺文件只返回失败结果，不抛异常。
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('./helpers');
const probe = require('../src/probe');

function findFfmpegBin() {
  try {
    const p = require('@ffmpeg-installer/ffmpeg').path;
    if (p && fs.existsSync(p)) return p;
  } catch (e) {
    /* 没装 @ffmpeg-installer 就退回老夹具路径 */
  }
  const ff = h.findFfmpeg();
  return ff ? ff.ffmpeg : null;
}

const FFMPEG = findFfmpegBin();
const FFPROBE = (h.findFfmpeg() || {}).ffprobe || null;
const noFfmpeg = !FFMPEG;
// 明确不存在的 ffprobe 路径（目录也不存在）：用来触发 ffmpeg 回退
const MISSING_PROBE = path.join(os.tmpdir(), 'landash-no-such-probe-dir', 'ffprobe.exe');
const MISSING_FFMPEG = path.join(os.tmpdir(), 'landash-no-such-ffmpeg-dir', 'ffmpeg.exe');

describe('O-04 统一媒体探测（probe.js）', () => {
  let tmp, clip, audioOnly, badFile;

  before(async () => {
    if (noFfmpeg) return;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-probe-'));
    clip = path.join(tmp, 'clip.mp4');
    audioOnly = path.join(tmp, 'tone.m4a');
    badFile = path.join(tmp, 'bad.mp4');
    fs.writeFileSync(badFile, '这不是媒体文件，只是普通文本', 'utf8');
    // 320x180 h264 + aac，时长约 2 秒
    await h.runFfmpeg(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip
    ]);
    await h.runFfmpeg(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', audioOnly
    ]);
  });

  after(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test('ffprobe 不存在时 probeResolution 回退 ffmpeg -i 解析出宽高', { skip: noFfmpeg ? '本机没有 ffmpeg，跳过' : false }, async () => {
    const r = await probe.probeResolution(clip, { ffprobePath: MISSING_PROBE, ffmpegPath: FFMPEG, timeoutMs: 15000 });
    assert.deepStrictEqual(r, { width: 320, height: 180 });
  });

  test('ffprobe 不存在时 probeMedia 回退 ffmpeg -i 解析出编码/宽高/时长', { skip: noFfmpeg ? '本机没有 ffmpeg，跳过' : false }, async () => {
    const r = await probe.probeMedia(clip, { ffprobePath: MISSING_PROBE, ffmpegPath: FFMPEG, timeoutMs: 15000 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.hasVideo, true);
    assert.strictEqual(r.vcodec, 'h264');
    assert.strictEqual(r.acodec, 'aac');
    assert.strictEqual(r.width, 320);
    assert.strictEqual(r.height, 180);
    assert.ok(Math.abs(r.duration - 2) < 0.6, `时长应≈2s，实际 ${r.duration}`);
  });

  test('ffprobe 可用时 probeResolution / probeMedia 仍走 ffprobe', { skip: !FFPROBE || noFfmpeg ? '本机没有 ffprobe/ffmpeg，跳过' : false }, async () => {
    // ffmpegPath 故意给不存在的路径：如果没走 ffprobe 而落到回退，必然拿不到结果
    const res = await probe.probeResolution(clip, { ffprobePath: FFPROBE, ffmpegPath: MISSING_FFMPEG, timeoutMs: 15000 });
    assert.deepStrictEqual(res, { width: 320, height: 180 });
    const info = await probe.probeMedia(clip, { ffprobePath: FFPROBE, ffmpegPath: MISSING_FFMPEG, timeoutMs: 15000 });
    assert.strictEqual(info.ok, true);
    assert.strictEqual(info.hasVideo, true);
    assert.strictEqual(info.vcodec, 'h264');
    assert.strictEqual(info.acodec, 'aac');
    assert.strictEqual(info.width, 320);
    assert.strictEqual(info.height, 180);
    assert.ok(Math.abs(info.duration - 2) < 0.6, `时长应≈2s，实际 ${info.duration}`);
  });

  test('ffprobe 路径存在但执行失败时自动回退 ffmpeg -i', { skip: noFfmpeg ? '本机没有 ffmpeg，跳过' : false }, async () => {
    // 用普通文本文件冒充 ffprobe：existsSync 为真，但一启动就失败
    const res = await probe.probeResolution(clip, { ffprobePath: badFile, ffmpegPath: FFMPEG, timeoutMs: 15000 });
    assert.deepStrictEqual(res, { width: 320, height: 180 });
    const info = await probe.probeMedia(clip, { ffprobePath: badFile, ffmpegPath: FFMPEG, timeoutMs: 15000 });
    assert.strictEqual(info.ok, true);
    assert.strictEqual(info.hasVideo, true);
    assert.strictEqual(info.width, 320);
    assert.strictEqual(info.height, 180);
  });

  test('坏文件 / 不存在的文件返回 ok:false 或 null，不抛异常', { skip: noFfmpeg ? '本机没有 ffmpeg，跳过' : false }, async () => {
    const variants = [
      { ffprobePath: MISSING_PROBE, ffmpegPath: FFMPEG },
      { ffprobePath: FFPROBE || badFile, ffmpegPath: FFMPEG }
    ];
    for (const v of variants) {
      const res = await probe.probeResolution(badFile, { ...v, timeoutMs: 15000 });
      assert.strictEqual(res, null);
      const info = await probe.probeMedia(badFile, { ...v, timeoutMs: 15000 });
      assert.strictEqual(info.ok, false);
      assert.strictEqual(info.hasVideo, false);
      assert.strictEqual(info.width, null);
      assert.strictEqual(info.height, null);
    }
    const missing = path.join(tmp, '不存在的文件.mp4');
    assert.strictEqual(await probe.probeResolution(missing, { ffprobePath: MISSING_PROBE, ffmpegPath: FFMPEG, timeoutMs: 15000 }), null);
    const info2 = await probe.probeMedia(missing, { ffprobePath: MISSING_PROBE, ffmpegPath: FFMPEG, timeoutMs: 15000 });
    assert.strictEqual(info2.ok, false);
    assert.strictEqual(info2.hasVideo, false);
    // 连 ffmpeg 都不可用（路径不存在）时也只是失败结果，不 reject
    const info3 = await probe.probeMedia(clip, { ffprobePath: MISSING_PROBE, ffmpegPath: MISSING_FFMPEG, timeoutMs: 15000 });
    assert.strictEqual(info3.ok, false);
    assert.strictEqual(await probe.probeResolution(clip, { ffprobePath: MISSING_PROBE, ffmpegPath: MISSING_FFMPEG, timeoutMs: 15000 }), null);
  });

  test('纯音频文件：ffprobe 不存在时 ffmpeg 回退返回 ok:true 且 hasVideo:false', { skip: noFfmpeg ? '本机没有 ffmpeg，跳过' : false }, async () => {
    const info = await probe.probeMedia(audioOnly, { ffprobePath: MISSING_PROBE, ffmpegPath: FFMPEG, timeoutMs: 15000 });
    assert.strictEqual(info.ok, true);
    assert.strictEqual(info.hasVideo, false);
    assert.strictEqual(info.vcodec, null);
    assert.strictEqual(info.acodec, 'aac');
    assert.strictEqual(info.width, null);
    assert.strictEqual(await probe.probeResolution(audioOnly, { ffprobePath: MISSING_PROBE, ffmpegPath: FFMPEG, timeoutMs: 15000 }), null);
  });

  test('isFfprobeAvailable：不存在的显式路径为 false，真实可执行文件名按存在性判断', () => {
    assert.strictEqual(probe.isFfprobeAvailable(MISSING_PROBE), false);
    assert.strictEqual(probe.isFfprobeAvailable(''), false);
    assert.strictEqual(probe.isFfprobeAvailable(null), false);
    assert.strictEqual(probe.isFfprobeAvailable(undefined), false);
    assert.strictEqual(probe.isFfprobeAvailable('definitely-not-a-real-binary-xyz'), false);
    // 任意存在的文件（显式路径）视为存在；是否真能执行由调用处出错后回退兜底
    assert.strictEqual(probe.isFfprobeAvailable(__filename), true);
    if (FFPROBE) assert.strictEqual(probe.isFfprobeAvailable(FFPROBE), true);
  });

  test('parseFfmpegInfo 兼容 (und) 流标记与 SAR/DAR/编码 tag 干扰', () => {
    const sample = [
      'ffmpeg version 4.1 Copyright (c) 2000-2018 the FFmpeg developers',
      "Input #0, flv, from 'a.flv':",
      '  Metadata:',
      '    encoder         : Lavf58.20.100',
      '  Duration: 00:01:02.50, start: 0.000000, bitrate: 1500 kb/s',
      '    Stream #0:0(und): Video: h264 (High) (avc1 / 0x31637661), yuv420p, 1920x1080 [SAR 1:1 DAR 16:9], 1400 kb/s, 30 fps, 30 tbr, 1k tbn',
      '    Stream #0:1(und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 128 kb/s'
    ].join('\n');
    assert.deepStrictEqual(probe.parseFfmpegInfo(sample), {
      ok: true, hasVideo: true, vcodec: 'h264', acodec: 'aac', width: 1920, height: 1080, duration: 62.5
    });
    assert.deepStrictEqual(probe.parseResolutionFromFfmpeg(sample), { width: 1920, height: 1080 });

    // 只有 SAR/DAR、没有真实 WxH 的行不应误报
    const noRes = 'Input #0, mp4, from x\n  Stream #0:0: Video: mjpeg, yuvj420p, [SAR 1:1 DAR 4:3]';
    assert.strictEqual(probe.parseResolutionFromFfmpeg(noRes), null);
    // 编码 tag 0x31637661 不应被当成 0x31637 分辨率
    const tagOnly = 'Input #0, mp4, from x\n  Stream #0:0: Video: h264 (avc1 / 0x31637661), yuv420p';
    assert.strictEqual(probe.parseResolutionFromFfmpeg(tagOnly), null);
    // stderr 没有 Input #0（ffmpeg -i 失败）一律视为失败
    assert.strictEqual(probe.parseFfmpegInfo('a.mp4: Invalid data found when processing input'), null);
    assert.strictEqual(probe.parseResolutionFromFfmpeg('a.mp4: Invalid data found when processing input'), null);
  });

  test('server.js 分辨率探测：ffprobe 不可用（执行失败）时通过 ffmpeg 回退拿到宽高并写入 resCache', { skip: noFfmpeg ? '本机没有 ffmpeg，跳过' : false }, async () => {
    // 把临时文本文件当 ffprobePath 写进 appConfig：cfg.ffprobePath() 会原样返回它，
    // probe 识别到执行失败后回退 ffmpeg -i；与 PATH 里有没有 ffprobe 无关。
    const d = await h.startDashboard({
      ffmpeg: { ffmpeg: FFMPEG, ffprobe: badFile },
      files: [{ name: h.sessionFileName(0, '.mp4'), content: fs.readFileSync(clip) }]
    });
    try {
      let item = null;
      await h.waitFor(async () => {
        const j = JSON.parse((await d.api('/api/videos')).body);
        const it = j.list && j.list[0];
        if (it && it.res) {
          item = it;
          return true;
        }
        return false;
      }, 20000, 300);
      assert.strictEqual(item.res, '320×180');
      assert.strictEqual(item.resOk, false, '320x180 短边 180 低于默认阈值 1000，应标为非原画');
    } finally {
      await d.stop();
    }
  });
});
