'use strict';
// 录制引擎核心回归：用本地 HTTP 测试流 + 假 provider 走完“开始录制 → 分段文件 → 停止 → 历史落盘”，不访问外网。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const { spawnSync } = require('node:child_process');

const {
  createEngine,
  createDownloader,
  genRecordUUID,
  managerUtils,
  sanitizeFileNamePart,
  genSessionBaseName,
  groupCompletedSessions,
  mergeSessionFiles,
  isAppHeartbeatFresh
} = require('../build/engine-api.cjs');

const ffmpeg = require('@ffmpeg-installer/ffmpeg').path;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 15000, stepMs = 100) {
  const t0 = Date.now();
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor timeout');
    await sleep(stepMs);
  }
}

function makeFakeProvider(streamUrl) {
  function createRecorder(opts) {
    const listeners = new Map();
    const recorder = {
      id: opts.id || genRecordUUID(),
      providerId: 'DouYin',
      channelId: String(opts.channelId),
      remarks: opts.remarks || '',
      disableAutoCheck: !!opts.disableAutoCheck,
      extra: opts.extra || {},
      cookie: opts.cookie,
      auth: opts.auth,
      quality: opts.quality,
      qualityRetry: opts.qualityRetry ?? 0,
      segment: opts.segment ?? 90,
      videoFormat: opts.videoFormat || 'auto',
      recorderType: opts.recorderType || 'ffmpeg',
      state: 'idle',
      cache: null,
      appendTimeline: null,
      recordHandle: null,
      liveInfo: null,
      on(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      emit(evt, payload) {
        for (const fn of listeners.get(evt) || []) fn(payload);
      },
      getChannelURL() {
        return `https://live.douyin.com/${this.channelId}`;
      },
      async getLiveInfo() {
        return { living: true, owner: '假主播', title: '假标题', liveId: 'fake-live-1' };
      },
      async getStream() {
        return { name: '原画', source: '自动', url: streamUrl };
      },
      checkLiveStatusAndRecord: managerUtils.singleton(async function ({ getSavePath }) {
        if (this.recordHandle) return this.recordHandle;
        this.liveInfo = {
          living: true, owner: '假主播', title: '假标题', liveId: 'fake-live-1',
          avatar: '', cover: '', liveStartTime: new Date(), recordStartTime: new Date()
        };
        this.emit('stateChange', { state: 'recording' });
        let ended = false;
        const onEnd = (reason) => {
          if (ended) return;
          ended = true;
          this.recordHandle?.stop(String(reason));
        };
        const rt = this.recorderType || 'ffmpeg';
        const downloader = createDownloader(rt, {
          url: streamUrl,
          outputOptions: [],
          inputOptions: ['-rw_timeout', '10000000'],
          segment: 1,
          getSavePath: (opts2) => getSavePath({
            owner: '假主播', title: opts2.title ?? '假标题', startTime: opts2.startTime,
            extraMs: opts2.extraMs, liveStartTime: this.liveInfo.liveStartTime, recordStartTime: this.liveInfo.recordStartTime
          }),
          formatName: 'flv',
          disableDanma: true,
          videoFormat: rt === 'bililive' ? 'flv' : 'ts',
          debugLevel: 'none',
          headers: {}
        }, onEnd, async () => ({ title: '假标题', cover: '' }));
        downloader.on('videoFileCreated', (d) => this.emit('videoFileCreated', d));
        downloader.on('videoFileCompleted', (d) => this.emit('videoFileCompleted', d));
        downloader.on('DebugLog', (d) => this.emit('DebugLog', d));
        downloader.on('progress', (p) => {
          if (this.recordHandle) this.recordHandle.progress = p;
          this.emit('progress', p);
        });
        downloader.run();
        const stop = managerUtils.singleton(async (reason) => {
          if (!this.recordHandle) return;
          this.emit('stateChange', { state: 'stopping-record' });
          try { await downloader.stop(); } catch { /* ignore */ }
          this.emit('RecordStop', { recordHandle: this.recordHandle, reason });
          this.recordHandle = null;
          this.liveInfo = null;
          this.emit('stateChange', { state: 'idle' });
        });
        this.recordHandle = {
          id: genRecordUUID(), stream: '原画', source: '自动', recorderType: 'ffmpeg', url: streamUrl,
          savePath: downloader.videoFilePath, progress: null, stop, cut: () => {}
        };
        this.emit('RecordStart', this.recordHandle);
        return this.recordHandle;
      }),
      toJSON() {
        return {
          providerId: this.providerId, id: this.id, channelId: this.channelId, remarks: this.remarks,
          disableAutoCheck: this.disableAutoCheck, extra: this.extra, liveInfo: this.liveInfo
        };
      }
    };
    return recorder;
  }
  return {
    id: 'DouYin',
    name: '抖音',
    siteURL: 'https://live.douyin.com/',
    matchURL(u) { return /douyin\.com/.test(u); },
    async resolveChannelInfoFromURL() { return { id: 'fake', title: '假标题', owner: '假主播', uid: 'u1', avatar: '' }; },
    createRecorder,
    fromJSON: (json) => createRecorder(json),
    setFFMPEGOutputArgs() {}
  };
}

test('引擎：添加房间 → 录制测试流 → 停止 → 历史/状态落盘', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-engine-test-'));
  const dataDir = path.join(tmp, 'data');
  const recordsDir = path.join(tmp, 'records');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(recordsDir, { recursive: true });
  const appConfigPath = path.join(tmp, 'config.json');
  fs.writeFileSync(appConfigPath, JSON.stringify({
    inputFolders: [recordsDir],
    recorder: { autoRecord: false, recorderType: 'ffmpeg', checkInterval: 20, maxThreadCount: 2, waitTime: 50, segment: 90, qualityRetry: 0, recordRetryImmediately: false }
  }, null, 2));

  // 生成 12 秒测试流，用本地 HTTP 慢慢吐给 ffmpeg
  const streamFile = path.join(tmp, 'stream.ts');
  execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=12:size=160x120:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', '-c:a', 'aac', '-f', 'mpegts', streamFile], { stdio: 'ignore' });
  const streamBuf = fs.readFileSync(streamFile);
  const streamServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(streamBuf.length) });
    let off = 0;
    const step = Math.max(1024, Math.floor(streamBuf.length / 60));
    const timer = setInterval(() => {
      if (off >= streamBuf.length) {
        clearInterval(timer);
        res.end();
        return;
      }
      res.write(streamBuf.subarray(off, Math.min(streamBuf.length, off + step)));
      off += step;
    }, 50);
    req.on('close', () => clearInterval(timer));
  });
  await new Promise((resolve) => streamServer.listen(0, '127.0.0.1', resolve));
  const streamUrl = `http://127.0.0.1:${streamServer.address().port}/stream.ts`;

  const engine = await createEngine({
    appConfigPath, dataDir, ffmpegPath: ffmpeg,
    providers: [makeFakeProvider(streamUrl)],
    log: () => {}
  });
  try {
    const added = await engine.addRecorder({ providerId: 'DouYin', channelId: 'fake', remarks: '假房间', disableAutoCheck: true });
    assert.ok(added.id);
    const id = added.id;

    // 手动开始录制
    await engine.startRecord(id);
    const rec = await waitFor(() => {
      const r = engine.getRecorder(id);
      return r && r.recordHandle && r.state === 'recording' ? r : null;
    }, 10000);
    assert.ok(rec.recordHandle.savePath.includes(recordsDir));
    const created = await waitFor(() => {
      const h = engine.history.queryRecordsByRoomAndPlatform({ room_id: 'fake', platform: 'DouYin', pageSize: 10 });
      return h.data.length ? h.data[0] : null;
    }, 10000);

    await sleep(900);
    await engine.stopRecord(id);
    const completed = await waitFor(() => {
      const h = engine.history.queryRecordsByRoomAndPlatform({ room_id: 'fake', platform: 'DouYin', pageSize: 10 });
      const r = h.data.find((x) => x.video_file === created.video_file);
      return r && r.status === 'completed' ? r : null;
    }, 15000);
    assert.ok(fs.existsSync(completed.video_file), '录制文件应存在');
    assert.ok(fs.statSync(completed.video_file).size > 0, '录制文件应非空');
    assert.ok(completed.record_end_time >= completed.record_start_time);
    assert.equal(completed.live_id, 'fake-live-1');
    assert.equal(completed.room_id, 'fake');

    // 场次元数据 sidecar：供录像库脱离历史表直接归并与展示
    const sidecar = JSON.parse(fs.readFileSync(completed.video_file + '.meta.json', 'utf8'));
    assert.equal(sidecar.liveId, 'fake-live-1');
    assert.equal(sidecar.status, 'completed');
    assert.equal(sidecar.title, '假标题');
    assert.ok(sidecar.recordStartTime > 0);
    assert.ok(sidecar.recordEndTime >= sidecar.recordStartTime);

    // 封面预热：录制完成后引擎异步抽帧并把 thumb 回写到 sidecar（轮询等待，生成不阻塞 completed 落盘）
    const thumbFile = await waitFor(() => {
      try {
        const sc = JSON.parse(fs.readFileSync(completed.video_file + '.meta.json', 'utf8'));
        return typeof sc.thumb === 'string' && sc.thumb && fs.statSync(sc.thumb).size > 0 ? sc.thumb : null;
      } catch {
        return null;
      }
    }, 10000);
    assert.equal(path.dirname(thumbFile), path.join(dataDir, 'thumbs'), '封面应预热在 dataDir/thumbs 下');
    assert.ok(fs.statSync(thumbFile).size > 0, '封面文件应非空');
    const head = fs.readFileSync(thumbFile).subarray(0, 2);
    assert.deepEqual([...head], [0xff, 0xd8], '封面应为有效 JPEG（FF D8 头）');
    // completed 状态在封面生成前就已落盘，重读 sidecar 仍保留原有字段
    const sidecarAfter = JSON.parse(fs.readFileSync(completed.video_file + '.meta.json', 'utf8'));
    assert.equal(sidecarAfter.status, 'completed');
    assert.equal(sidecarAfter.liveId, 'fake-live-1');
    assert.equal(sidecarAfter.thumb, thumbFile);

    // 状态快照落盘
    engine.flushState();
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
    assert.equal(state.rooms[id].state, 'idle');

    // 历史增量同步：带 revision/epoch，sinceRev 只返回之后新增/更新的记录
    const fullHist = engine.history.queryRecordsByRoomAndPlatform({ room_id: 'fake', platform: 'DouYin', pageSize: 10 });
    assert.ok(fullHist.revision > 0);
    assert.ok(typeof fullHist.epoch === 'string' && fullHist.epoch.length > 0);
    const incEmpty = engine.history.queryRecordsByRoomAndPlatform({ room_id: 'fake', platform: 'DouYin', sinceRev: fullHist.revision });
    assert.equal(incEmpty.data.length, 0);
    const incFromZero = engine.history.queryRecordsByRoomAndPlatform({ room_id: 'fake', platform: 'DouYin', sinceRev: 0 });
    assert.ok(incFromZero.data.length >= 1);

    // 房间修改与删除
    const updated = await engine.updateRecorder({ id, remarks: '改名', quality: 'hd' });
    assert.equal(updated.remarks, '改名');
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'rooms.json'), 'utf8'));
    assert.equal(raw.rooms[0].remarks, '改名');
    await engine.removeRecorder(id, true);
    assert.equal(engine.listRecorders({ pageSize: 100 }).pagination.total, 0);
    const h2 = engine.history.queryRecordsByRoomAndPlatform({ room_id: 'fake', platform: 'DouYin', pageSize: 10 });
    assert.equal(h2.data.length, 0);
  } finally {
    await engine.shutdown();
    await new Promise((resolve) => streamServer.close(resolve));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('专用引擎 BililiveRecorder.Cli：本地 FLV 流可录制并正常收尾', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-engine-bili-'));
  const dataDir = path.join(tmp, 'data');
  const recordsDir = path.join(tmp, 'records');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(recordsDir, { recursive: true });
  const appConfigPath = path.join(tmp, 'config.json');
  fs.writeFileSync(appConfigPath, JSON.stringify({
    inputFolders: [recordsDir],
    recorder: { autoRecord: false, recorderType: 'bililive', checkInterval: 20, maxThreadCount: 2, waitTime: 50, segment: 1, qualityRetry: 0, recordRetryImmediately: false }
  }, null, 2));

  const streamFile = path.join(tmp, 'stream.flv');
  execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=12:size=160x120:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', '-c:a', 'aac', '-f', 'flv', streamFile], { stdio: 'ignore' });
  const streamBuf = fs.readFileSync(streamFile);
  const streamServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/x-flv' });
    let off = 0;
    const timer = setInterval(() => {
      if (res.writableEnded) return;
      if (off >= streamBuf.length) off = 0;
      res.write(streamBuf.subarray(off, Math.min(streamBuf.length, off + 2048)));
      off += 2048;
    }, 30);
    req.on('close', () => clearInterval(timer));
  });
  await new Promise((resolve) => streamServer.listen(0, '127.0.0.1', resolve));
  const streamUrl = `http://127.0.0.1:${streamServer.address().port}/live.flv`;

  // 复制到临时目录运行，避免 BililiveRecorder.Cli 把运行日志写进仓库 resources/bin/logs
  const cliSrc = path.resolve(__dirname, '../../resources/bin/BililiveRecorder.Cli.exe');
  const cliDst = path.join(tmp, 'bin', 'BililiveRecorder.Cli.exe');
  fs.mkdirSync(path.dirname(cliDst), { recursive: true });
  fs.copyFileSync(cliSrc, cliDst);

  const engine = await createEngine({
    appConfigPath, dataDir, ffmpegPath: ffmpeg,
    bililivePath: cliDst,
    providers: [makeFakeProvider(streamUrl)],
    log: () => {}
  });
  try {
    const added = await engine.addRecorder({ providerId: 'DouYin', channelId: 'fake-bili', remarks: '假房间', disableAutoCheck: true });
    await engine.startRecord(added.id);
    await waitFor(() => {
      const r = engine.getRecorder(added.id);
      return r && r.recordHandle && r.recordHandle.savePath ? r : null;
    }, 12000);
    const created = await waitFor(() => {
      const h = engine.history.queryRecordsByRoomAndPlatform({ room_id: 'fake-bili', platform: 'DouYin', pageSize: 10 });
      return h.data.length ? h.data[0] : null;
    }, 15000);
    await sleep(1500);
    await engine.stopRecord(added.id);
    const completed = await waitFor(() => {
      const h = engine.history.queryRecordsByRoomAndPlatform({ room_id: 'fake-bili', platform: 'DouYin', pageSize: 10 });
      const r = h.data.find((x) => x.video_file === created.video_file);
      return r && r.status === 'completed' ? r : null;
    }, 15000);
    await sleep(300);
    assert.ok(fs.existsSync(completed.video_file), '专用引擎录制文件应存在');
    assert.ok(fs.statSync(completed.video_file).size > 0, '专用引擎录制文件应非空');
  } finally {
    await engine.shutdown();
    await new Promise((resolve) => streamServer.close(resolve));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('录制护栏：并发上限与磁盘余量不足时拒绝开始录制', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-engine-guard-'));
  const dataDir = path.join(tmp, 'data');
  const recordsDir = path.join(tmp, 'records');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(recordsDir, { recursive: true });
  const appConfigPath = path.join(tmp, 'config.json');
  fs.writeFileSync(appConfigPath, JSON.stringify({
    inputFolders: [recordsDir],
    recorder: { autoRecord: false, recorderType: 'ffmpeg', maxConcurrentRecordings: 1, minFreeDiskGb: 0 }
  }, null, 2));

  const engine = await createEngine({
    appConfigPath, dataDir, ffmpegPath: ffmpeg,
    providers: [makeFakeProvider('http://127.0.0.1:1/unused')],
    log: () => {}
  });
  try {
    const a = await engine.addRecorder({ providerId: 'DouYin', channelId: 'guard-a', remarks: 'A', disableAutoCheck: true });
    const b = await engine.addRecorder({ providerId: 'DouYin', channelId: 'guard-b', remarks: 'B', disableAutoCheck: true });
    const ra = engine.manager.getRecorder(a.id);
    // 模拟 A 已占用一个录制名额
    ra.recordHandle = { stop: async () => {} };
    await assert.rejects(() => engine.startRecord(b.id), /已达最大同时录制数/);
    ra.recordHandle = null;

    // 磁盘余量阈值极高：开始前被拒绝
    fs.writeFileSync(appConfigPath, JSON.stringify({
      inputFolders: [recordsDir],
      recorder: { autoRecord: false, recorderType: 'ffmpeg', maxConcurrentRecordings: 0, minFreeDiskGb: 999999 }
    }, null, 2));
    await engine.reloadConfig();
    await assert.rejects(() => engine.startRecord(b.id), /磁盘剩余空间不足/);
  } finally {
    await engine.shutdown();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('Cookie 密钥文件：平台/房间 Cookie 由 secrets.json 提供，不落 rooms.json，热加载生效', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-engine-secrets-'));
  const dataDir = path.join(tmp, 'data');
  const recordsDir = path.join(tmp, 'records');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(recordsDir, { recursive: true });
  const appConfigPath = path.join(tmp, 'config.json');
  fs.writeFileSync(appConfigPath, JSON.stringify({
    inputFolders: [recordsDir],
    recorder: { autoRecord: false, recorderType: 'ffmpeg', maxConcurrentRecordings: 0, minFreeDiskGb: 0 }
  }, null, 2));
  const secretsPath = path.join(dataDir, 'secrets.json');
  fs.writeFileSync(secretsPath, JSON.stringify({
    version: 1,
    platformCookies: { douyin: 'ttwid=platform' },
    roomCookies: { 'DouYin|room-sec': 'room=secret' }
  }));
  const engine = await createEngine({
    appConfigPath, dataDir, secretsPath, ffmpegPath: ffmpeg,
    providers: [makeFakeProvider('http://127.0.0.1:1/unused')],
    log: () => {}
  });
  try {
    const added = await engine.addRecorder({ providerId: 'DouYin', channelId: 'room-sec', remarks: '有房间密钥', disableAutoCheck: true });
    assert.equal(engine.manager.getRecorder(added.id).auth, 'room=secret');
    assert.equal(engine.manager.getRecorder(added.id).cookie, 'room=secret');
    let roomsRaw = fs.readFileSync(path.join(dataDir, 'rooms.json'), 'utf8');
    assert.ok(!roomsRaw.includes('room=secret'), 'rooms.json 不应含房间 Cookie');
    assert.ok(!roomsRaw.includes('"cookie"'), 'rooms.json 不应写 cookie 字段');

    const added2 = await engine.addRecorder({ providerId: 'DouYin', channelId: 'room-plain', remarks: '平台密钥', disableAutoCheck: true, cookie: 'injected=1' });
    assert.equal(engine.manager.getRecorder(added2.id).auth, 'ttwid=platform');
    roomsRaw = fs.readFileSync(path.join(dataDir, 'rooms.json'), 'utf8');
    assert.ok(!roomsRaw.includes('injected=1'), 'API 传入的 cookie 不得写入 rooms.json');

    await engine.updateRecorder({ id: added.id, remarks: '改名', cookie: 'hack=1' });
    roomsRaw = fs.readFileSync(path.join(dataDir, 'rooms.json'), 'utf8');
    assert.ok(!roomsRaw.includes('hack=1'));
    assert.equal(engine.manager.getRecorder(added.id).auth, 'room=secret');

    // 更新密钥文件后热加载：房间密钥被移除 → 回落到新的平台 Cookie
    fs.writeFileSync(secretsPath, JSON.stringify({ version: 1, platformCookies: { douyin: 'ttwid=new' }, roomCookies: {} }));
    await engine.reloadConfig();
    assert.equal(engine.manager.getRecorder(added.id).auth, 'ttwid=new');
    assert.equal(engine.manager.getRecorder(added2.id).auth, 'ttwid=new');
  } finally {
    await engine.shutdown();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('房间级覆写：quality/segment/recorderType 生效、暴露 overrides、传 null 清除回退全局', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-engine-overrides-'));
  const dataDir = path.join(tmp, 'data');
  const recordsDir = path.join(tmp, 'records');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(recordsDir, { recursive: true });
  const appConfigPath = path.join(tmp, 'config.json');
  fs.writeFileSync(appConfigPath, JSON.stringify({
    inputFolders: [recordsDir],
    recorder: { autoRecord: false, recorderType: 'ffmpeg', segment: 90, quality: 'highest', douyin: { quality: 'origin', formatName: 'auto' } }
  }, null, 2));
  const engine = await createEngine({
    appConfigPath, dataDir, ffmpegPath: ffmpeg,
    providers: [makeFakeProvider('http://127.0.0.1:1/unused')],
    log: () => {}
  });
  try {
    const added = await engine.addRecorder({ providerId: 'DouYin', channelId: 'ov-1', remarks: '覆写', disableAutoCheck: true, quality: 'uhd', segment: 30, recorderType: 'bililive' });
    let rec = engine.manager.getRecorder(added.id);
    assert.equal(rec.quality, 'uhd');
    assert.equal(rec.segment, 30);
    assert.equal(rec.recorderType, 'bililive');
    let item = engine.listRecorders({ pageSize: 100 }).data.find((r) => r.id === added.id);
    assert.deepEqual(item.overrides, { quality: 'uhd', segment: 30, recorderType: 'bililive' });

    await engine.updateRecorder({ id: added.id, quality: null, segment: null, recorderType: null });
    rec = engine.manager.getRecorder(added.id);
    assert.equal(rec.quality, 'origin');
    assert.equal(rec.segment, 90);
    assert.equal(rec.recorderType, 'ffmpeg');
    item = engine.listRecorders({ pageSize: 100 }).data.find((r) => r.id === added.id);
    assert.deepEqual(item.overrides, {});
  } finally {
    await engine.shutdown();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ---------------- 录完即合（引擎侧）：helper 单测 / ffmpeg 合并 / 端到端 ----------------

test('录完即合 helper：命名规则与 src/shared/naming.ts 一致', () => {
  assert.equal(sanitizeFileNamePart('a<b>c:d"e/f\\g|h?i*j'), 'a_b_c_d_e_f_g_h_i_j');
  assert.equal(sanitizeFileNamePart('x\u0000y\u001fz'), 'x_y_z');
  assert.equal(sanitizeFileNamePart('名字..  '), '名字');
  assert.equal(sanitizeFileNamePart(''), '未命名');
  assert.equal(sanitizeFileNamePart('   '), '未命名');
  assert.equal(sanitizeFileNamePart(null), '未命名');
  assert.equal(sanitizeFileNamePart('abc', 2), 'ab');
  const longName = 't'.repeat(150);
  assert.equal(sanitizeFileNamePart(longName).length, 100);

  assert.equal(genSessionBaseName({ title: '标题', date: '2026-01-02' }), '标题_2026-01-02');
  const ts = new Date(2026, 0, 2, 3, 4, 5).getTime();
  assert.equal(genSessionBaseName({ title: '标题', date: '2026-01-02', startTimestamp: ts }), '标题_2026-01-02_030405');
  assert.equal(genSessionBaseName({ title: '标题', date: '2026-01-02', startTimestamp: 0 }), '标题_2026-01-02');
  assert.equal(genSessionBaseName({ title: '标题', date: '2026-01-02', startTimestamp: Number.NaN }), '标题_2026-01-02');
  assert.equal(genSessionBaseName({ title: '', date: '2026-01-02' }), '未命名_2026-01-02');
  assert.equal(genSessionBaseName({ title: 'a/b:c', date: '2026-01-02' }), 'a_b_c_2026-01-02');
  assert.equal(genSessionBaseName({ title: '标题', date: '2026/01/02' }), '标题_2026_01_02');
  assert.equal(genSessionBaseName({ title: longName, date: '2026-01-02' }), `${'t'.repeat(100)}_2026-01-02`);

  // 心跳新鲜度判断
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-engine-hb-'));
  try {
    const hbPath = path.join(tmp, 'app-heartbeat.json');
    const NOW = 1_800_000_000_000;
    assert.equal(isAppHeartbeatFresh(hbPath, { now: NOW }), false, '心跳文件不存在视为 App 未运行');
    fs.writeFileSync(hbPath, '{broken', 'utf8');
    assert.equal(isAppHeartbeatFresh(hbPath, { now: NOW }), false, '损坏心跳视为 App 未运行');
    fs.writeFileSync(hbPath, JSON.stringify({ ts: NOW - 30_000 }), 'utf8');
    assert.equal(isAppHeartbeatFresh(hbPath, { now: NOW }), true);
    fs.writeFileSync(hbPath, JSON.stringify({ ts: NOW - 90_000 }), 'utf8');
    assert.equal(isAppHeartbeatFresh(hbPath, { now: NOW }), true, '恰好 90s 仍视为新鲜');
    fs.writeFileSync(hbPath, JSON.stringify({ ts: NOW - 90_001 }), 'utf8');
    assert.equal(isAppHeartbeatFresh(hbPath, { now: NOW }), false, '超过 90s 视为过期');
    fs.writeFileSync(hbPath, JSON.stringify({ ts: NOW, stopped: true }), 'utf8');
    assert.equal(isAppHeartbeatFresh(hbPath, { now: NOW }), false, 'stopped=true 视为 App 已退出');
    fs.writeFileSync(hbPath, JSON.stringify({ ts: 0, stopped: true }), 'utf8');
    assert.equal(isAppHeartbeatFresh(hbPath, { now: NOW }), false);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('录完即合 helper：groupCompletedSessions 归并 / 活跃跳过 / 延迟 / 窗口过滤', () => {
  const NOW = 1_800_000_000_000;
  const MIN = 60 * 1000;
  const mk = (over) => ({
    platform: 'DouYin', room_id: 'r1', name: '主播A', title: '标题A', live_id: 'L1', status: 'completed',
    video_file: '/fake/a.ts', record_start_time: 0, record_end_time: 0, live_start_time: null, ...over
  });
  const allExist = () => true;

  // 1) 同 live_id 多段归并为一场，文件按 record_start_time 排序，live_start_time 优先作起点
  const recs = [
    mk({ video_file: '/fake/p2.ts', record_start_time: NOW - 50 * MIN, record_end_time: NOW - 40 * MIN, live_start_time: NOW - 55 * MIN, title: '标题A' }),
    mk({ video_file: '/fake/p1.ts', record_start_time: NOW - 60 * MIN, record_end_time: NOW - 50 * MIN, live_start_time: NOW - 55 * MIN, title: '标题A' }),
    mk({ video_file: '/fake/p3.ts', record_start_time: NOW - 40 * MIN, record_end_time: NOW - 5 * MIN, live_start_time: NOW - 55 * MIN, title: '标题A' })
  ];
  let out = groupCompletedSessions(recs, { now: NOW, fileExists: allExist });
  assert.equal(out.length, 1);
  const s = out[0];
  assert.deepEqual(s.files, ['/fake/p1.ts', '/fake/p2.ts', '/fake/p3.ts']);
  assert.equal(s.startMs, NOW - 55 * MIN);
  assert.equal(s.endMs, NOW - 5 * MIN);
  assert.equal(s.liveId, 'L1');
  assert.equal(s.roomId, 'r1');
  assert.equal(s.platform, 'DouYin');
  assert.equal(s.title, '标题A');
  assert.equal(s.owner, '主播A');
  assert.equal(s.key, `DouYin|r1|L1|${NOW - 55 * MIN}|${NOW - 5 * MIN}|3`);
  // 输出项只含约定字段
  assert.deepEqual(Object.keys(s).sort(), ['endMs', 'files', 'key', 'liveId', 'owner', 'platform', 'roomId', 'startMs', 'title']);

  // 2) 无 live_id：同 name（或 title）+ 相邻间隔 ≤ 30 分钟链式归并；> 30 分钟拆场
  const noLive = [
    mk({ live_id: null, video_file: '/fake/n1.ts', record_start_time: NOW - 180 * MIN, record_end_time: NOW - 170 * MIN, name: '主播B', title: '第一场' }),
    mk({ live_id: null, video_file: '/fake/n2.ts', record_start_time: NOW - 160 * MIN, record_end_time: NOW - 150 * MIN, name: '主播B', title: '第一场' }),
    mk({ live_id: null, video_file: '/fake/n3.ts', record_start_time: NOW - 110 * MIN, record_end_time: NOW - 100 * MIN, name: '主播B', title: '第一场' }), // 距 n2 结束 40min → 新场
    mk({ live_id: null, video_file: '/fake/n4.ts', record_start_time: NOW - 170 * MIN, record_end_time: NOW - 165 * MIN, name: '主播C', title: '另一场' })
  ];
  out = groupCompletedSessions(noLive, { now: NOW, fileExists: allExist });
  assert.equal(out.length, 3);
  const b1 = out.find((x) => x.files.includes('/fake/n1.ts'));
  assert.deepEqual(b1.files, ['/fake/n1.ts', '/fake/n2.ts']);
  assert.equal(b1.liveId, '');
  assert.equal(b1.owner, '主播B');
  assert.equal(b1.title, '第一场');
  assert.equal(b1.key, `DouYin|r1|nolive|${NOW - 180 * MIN}|${NOW - 150 * MIN}|2`);
  const b2 = out.find((x) => x.files.includes('/fake/n3.ts'));
  assert.deepEqual(b2.files, ['/fake/n3.ts']);
  const c = out.find((x) => x.files.includes('/fake/n4.ts'));
  assert.equal(c.owner, '主播C');
  assert.equal(c.title, '另一场');
  // title 为空时回落 owner；owner 也为空回落 roomId
  const fallback = [
    mk({ live_id: 'L9', video_file: '/fake/f1.ts', record_start_time: NOW - 20 * MIN, record_end_time: NOW - 10 * MIN, name: '主播D', title: '' }),
    mk({ platform: 'HuYa', room_id: 'r9', live_id: 'L10', video_file: '/fake/f2.ts', record_start_time: NOW - 20 * MIN, record_end_time: NOW - 10 * MIN, name: '', title: '' })
  ];
  const fb = groupCompletedSessions(fallback, { now: NOW, fileExists: allExist });
  assert.equal(fb.length, 2);
  assert.equal(fb.find((x) => x.roomId === 'r1').title, '主播D');
  assert.equal(fb.find((x) => x.roomId === 'r9').title, 'r9');

  // 3) 活跃房间 / 活跃文件：整场跳过
  assert.equal(groupCompletedSessions(recs, { now: NOW, fileExists: allExist, activeRooms: new Set(['DouYin|r1']) }).length, 0);
  assert.equal(groupCompletedSessions(recs, { now: NOW, fileExists: allExist, activeRooms: ['DouYin|r1'] }).length, 0);
  assert.equal(groupCompletedSessions(recs, { now: NOW, fileExists: allExist, isRoomActive: (p, r) => p === 'DouYin' && r === 'r1' }).length, 0);
  assert.equal(groupCompletedSessions(recs, { now: NOW, fileExists: allExist, activeFiles: new Set(['/fake/p2.ts']) }).length, 0);
  assert.equal(groupCompletedSessions(recs, { now: NOW, fileExists: allExist, activeRooms: ['DouYin|r2'] }).length, 1, '其它房间活跃不影响本房间');

  // 4) delayMs：结束不足 delayMs 的场次视为未稳定
  const recent = [mk({ video_file: '/fake/r1.ts', record_start_time: NOW - 60 * 1000, record_end_time: NOW - 30 * 1000 })];
  assert.equal(groupCompletedSessions(recent, { now: NOW, fileExists: allExist, delayMs: 90 * 1000 }).length, 0);
  assert.equal(groupCompletedSessions(recent, { now: NOW, fileExists: allExist, delayMs: 0 }).length, 1);
  assert.equal(groupCompletedSessions(recent, { now: NOW, fileExists: allExist, delayMs: 30 * 1000 }).length, 1, '恰好等于 delayMs 视为已稳定');
  assert.equal(groupCompletedSessions(recent, { now: NOW, fileExists: allExist, delayMs: 31 * 1000 }).length, 0);

  // 5) 24h 窗口外排除（默认窗口 24h）
  const oldRecs = [mk({ video_file: '/fake/old.ts', record_start_time: NOW - 30 * 60 * MIN, record_end_time: NOW - 25 * 60 * MIN })];
  assert.equal(groupCompletedSessions(oldRecs, { now: NOW, fileExists: allExist }).length, 0);
  assert.equal(groupCompletedSessions(oldRecs, { now: NOW, fileExists: allExist, windowMs: 26 * 60 * MIN }).length, 1);

  // 6) 非 completed / 无 video_file / 文件不存在 不参与归并
  const dirty = [
    mk({ status: 'recording', video_file: '/fake/x1.ts', record_start_time: NOW - 10 * MIN, record_end_time: NOW - 5 * MIN }),
    mk({ status: 'interrupted', video_file: '/fake/x2.ts', record_start_time: NOW - 10 * MIN, record_end_time: NOW - 5 * MIN }),
    mk({ status: 'completed', video_file: '', record_start_time: NOW - 10 * MIN, record_end_time: NOW - 5 * MIN }),
    mk({ status: 'completed', video_file: '/fake/missing.ts', record_start_time: NOW - 10 * MIN, record_end_time: NOW - 5 * MIN })
  ];
  assert.equal(groupCompletedSessions(dirty, { now: NOW, fileExists: (f) => f !== '/fake/missing.ts' }).length, 0);
});

test('录完即合 helper：mergeSessionFiles 用真实 ffmpeg concat 合并并校验时长，缺文件返回失败不抛', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-engine-merge-'));
  try {
    const mkSeg = (name, freq) => {
      const f = path.join(tmp, name);
      execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=10', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=2`, '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', '-c:a', 'aac', '-f', 'mpegts', f], { stdio: 'ignore' });
      return f;
    };
    const seg1 = mkSeg('seg1.ts', 440);
    const seg2 = mkSeg('seg2.ts', 880);
    const outDir = path.join(tmp, 'out');
    const tmpDir = path.join(tmp, 'merge-tmp');
    const out = path.join(outDir, '合并 测试_2026-01-02_030405.mp4');
    const res = await mergeSessionFiles([seg1, seg2], out, { ffmpegPath: ffmpeg, tmpDir });
    assert.equal(res.ok, true, res.error);
    assert.ok(res.size > 0);
    assert.ok(fs.existsSync(out));
    assert.equal(fs.statSync(out).size, res.size);
    // 临时 list / tmp mp4 已清理
    assert.deepEqual(fs.readdirSync(tmpDir), []);
    assert.deepEqual(fs.readdirSync(outDir), [path.basename(out)]);
    // 用 ffmpeg -i 解析 stderr 的 Duration 校验时长约 4s（只依赖 ffmpeg，不依赖 ffprobe）
    const probe = spawnSync(ffmpeg, ['-hide_banner', '-i', out], { encoding: 'utf8', windowsHide: true });
    const m = String(probe.stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    assert.ok(m, `应能解析合并输出的 Duration：${probe.stderr}`);
    const durationSec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    assert.ok(durationSec >= 3.0 && durationSec <= 5.5, `合并时长应约 4s，实际 ${durationSec}s`);
    const streams = String(probe.stderr || '').match(/Stream #0:\d+.*: (Video|Audio):/g) || [];
    assert.equal(streams.length, 2, '合并输出应同时含视频与音频流');

    // 文件名含单引号：ffmpeg concat 语法转义验证
    const quoted = path.join(tmp, "it's quote.ts");
    fs.copyFileSync(seg1, quoted);
    const out2 = path.join(outDir, 'quoted.mp4');
    const res2 = await mergeSessionFiles([quoted, seg2], out2, { ffmpegPath: ffmpeg, tmpDir });
    assert.equal(res2.ok, true, res2.error);
    assert.ok(fs.statSync(out2).size > 0);

    // 缺文件：返回 { ok:false, error } 不抛，且不产生输出
    const out3 = path.join(outDir, 'missing.mp4');
    let threw = false;
    let res3 = null;
    try {
      res3 = await mergeSessionFiles([seg1, path.join(tmp, 'nope.ts')], out3, { ffmpegPath: ffmpeg, tmpDir });
    } catch {
      threw = true;
    }
    assert.equal(threw, false, '缺源文件不应抛出异常');
    assert.equal(res3.ok, false);
    assert.ok(typeof res3.error === 'string' && res3.error.length > 0);
    assert.equal(fs.existsSync(out3), false);
    // 空列表 / 无 ffmpeg 同样返回失败不抛
    const resEmpty = await mergeSessionFiles([], out3, { ffmpegPath: ffmpeg, tmpDir });
    assert.equal(resEmpty.ok, false);
    const resNoFfmpeg = await mergeSessionFiles([seg1], out3, { ffmpegPath: '' });
    assert.equal(resNoFfmpeg.ok, false);
    assert.deepEqual(fs.readdirSync(tmpDir), [], '失败路径也应清理临时文件');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('录完即合端到端：无心跳时引擎自动合并已结束场次并写 daemon-merges.jsonl；心跳新鲜时跳过', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-engine-automerge-'));
  const dataDir = path.join(tmp, 'data');
  const recordsDir = path.join(tmp, 'records');
  const outDir = path.join(tmp, 'out');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(recordsDir, { recursive: true });
  const heartbeatPath = path.join(tmp, 'app-heartbeat.json'); // 主进程约定：userData/app-heartbeat.json
  fs.writeFileSync(heartbeatPath, JSON.stringify({ ts: Date.now() }), 'utf8');
  const appConfigPath = path.join(tmp, 'config.json');
  fs.writeFileSync(appConfigPath, JSON.stringify({
    inputFolders: [recordsDir],
    outputFolder: outDir,
    autoMergeAfterRecord: true,
    recorder: { autoRecord: false, recorderType: 'ffmpeg', checkInterval: 20, maxThreadCount: 2, waitTime: 50, segment: 90, qualityRetry: 0, recordRetryImmediately: false }
  }, null, 2));

  const streamFile = path.join(tmp, 'stream.ts');
  execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=12:size=160x120:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', '-c:a', 'aac', '-f', 'mpegts', streamFile], { stdio: 'ignore' });
  const streamBuf = fs.readFileSync(streamFile);
  const streamServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(streamBuf.length) });
    let off = 0;
    const step = Math.max(1024, Math.floor(streamBuf.length / 60));
    const timer = setInterval(() => {
      if (off >= streamBuf.length) {
        clearInterval(timer);
        res.end();
        return;
      }
      res.write(streamBuf.subarray(off, Math.min(streamBuf.length, off + step)));
      off += step;
    }, 50);
    req.on('close', () => clearInterval(timer));
  });
  await new Promise((resolve) => streamServer.listen(0, '127.0.0.1', resolve));
  const streamUrl = `http://127.0.0.1:${streamServer.address().port}/stream.ts`;

  const engine = await createEngine({
    appConfigPath, dataDir, ffmpegPath: ffmpeg,
    providers: [makeFakeProvider(streamUrl)],
    autoMergeTickMs: 100,
    autoMergeDelayMs: 0,
    log: () => {}
  });
  const mergesPath = path.join(dataDir, 'daemon-merges.jsonl');
  const readMergeLines = () => {
    try {
      return fs.readFileSync(mergesPath, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  try {
    const added = await engine.addRecorder({ providerId: 'DouYin', channelId: 'fake', remarks: '假房间', disableAutoCheck: true });
    await engine.startRecord(added.id);
    await waitFor(() => {
      const r = engine.getRecorder(added.id);
      return r && r.recordHandle && r.state === 'recording' ? r : null;
    }, 10000);
    const created = await waitFor(() => {
      const h = engine.history.queryRecordsByRoomAndPlatform({ room_id: 'fake', platform: 'DouYin', pageSize: 10 });
      return h.data.length ? h.data[0] : null;
    }, 10000);
    await sleep(1200);
    await engine.stopRecord(added.id);
    const completed = await waitFor(() => {
      const h = engine.history.queryRecordsByRoomAndPlatform({ room_id: 'fake', platform: 'DouYin', pageSize: 10 });
      const r = h.data.find((x) => x.video_file === created.video_file);
      return r && r.status === 'completed' ? r : null;
    }, 15000);

    // 1) App 心跳新鲜：引擎直接跳过，多轮 tick 后仍无输出
    const skipped = await engine.runDaemonAutoMerge();
    assert.ok(skipped && skipped.skipped, `心跳新鲜时应跳过：${JSON.stringify(skipped)}`);
    assert.equal(skipped.skipped === 'app-alive' || skipped.skipped === 'busy', true, `skipped=${skipped.skipped}`);
    await sleep(700);
    assert.equal(fs.existsSync(mergesPath), false, '心跳新鲜时不应写 daemon-merges.jsonl');
    const outBefore = fs.existsSync(outDir) ? fs.readdirSync(outDir).filter((f) => f.endsWith('.mp4')) : [];
    assert.equal(outBefore.length, 0, '心跳新鲜时不应产生合并输出');

    // 2) 心跳过期（App 已退出）：引擎在后续 tick 自动合并
    fs.writeFileSync(heartbeatPath, JSON.stringify({ ts: Date.now() - 120000 }), 'utf8');
    const lines = await waitFor(() => {
      const l = readMergeLines();
      return l.length ? l : null;
    }, 20000, 150);
    assert.equal(lines.length, 1, '成功合并后应 append 一行 daemon-merges.jsonl');
    const line = lines[0];
    const mp4s = fs.readdirSync(outDir).filter((f) => f.endsWith('.mp4'));
    assert.equal(mp4s.length, 1, '输出目录应只有 1 个合并 MP4');
    const outputPath = path.join(outDir, mp4s[0]);
    assert.equal(line.outputPath, outputPath);
    assert.ok(fs.statSync(outputPath).size > 0, '合并输出应非空');
    assert.deepEqual(line.filePaths, [completed.video_file]);
    assert.equal(line.platform, 'DouYin');
    assert.equal(line.roomId, 'fake');
    assert.equal(line.liveId, 'fake-live-1');
    assert.equal(line.title, '假标题');
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(line.date), `date 应为本地 YYYY-MM-DD：${line.date}`);
    assert.ok(typeof line.at === 'number' && line.at > 0);
    // 输出文件名与主进程 autoMergeCompleted 规则一致：标题_YYYY-MM-DD_HHMMSS.mp4
    assert.ok(mp4s[0].startsWith('假标题_'), `输出文件名应以标题开头：${mp4s[0]}`);
    assert.ok(/^假标题_\d{4}-\d{2}-\d{2}_\d{6}\.mp4$/.test(mp4s[0]), `输出文件名规则不符：${mp4s[0]}`);

    // 合并输出可播放：Duration 应为正整数秒
    const probe = spawnSync(ffmpeg, ['-hide_banner', '-i', outputPath], { encoding: 'utf8', windowsHide: true });
    const dm = String(probe.stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    assert.ok(dm, `合并输出应可被 ffmpeg 解析：${probe.stderr}`);
    const dur = Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]);
    assert.ok(dur > 0.3 && dur < 10, `合并输出时长应接近录制时长：${dur}`);

    // 状态文件记录去重结果
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'daemon-merge-state.json'), 'utf8'));
    assert.equal(state.version, 1);
    const entries = Object.entries(state.done);
    assert.equal(entries.length, 1);
    assert.equal(entries[0][1].status, 'merged');
    assert.equal(entries[0][1].output, outputPath);
    assert.equal(entries[0][1].attempts, 1);

    // 3) 再次触发不会重复合并/重复追加
    const again = await engine.runDaemonAutoMerge();
    assert.ok(again && !again.error, JSON.stringify(again));
    await sleep(500);
    assert.equal(readMergeLines().length, 1, '不得重复写 daemon-merges.jsonl');
    assert.equal(fs.readdirSync(outDir).filter((f) => f.endsWith('.mp4')).length, 1, '不得重复产出 MP4');
    assert.ok(fs.readdirSync(dataDir).includes('daemon-merge-state.json'));
    // 源文件保持不动（只合并输出，不改动录制文件）
    assert.ok(fs.existsSync(completed.video_file), '录制源文件应保留');
  } finally {
    await engine.shutdown();
    await new Promise((resolve) => streamServer.close(resolve));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
