'use strict';
// 录制引擎核心回归：用本地 HTTP 测试流 + 假 provider 走完“开始录制 → 分段文件 → 停止 → 历史落盘”，不访问外网。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const { createEngine, createDownloader, genRecordUUID, managerUtils } = require('../build/engine-api.cjs');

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
