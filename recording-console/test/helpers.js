'use strict';
// 回归测试脚手架：起真实 server.js（独立端口/独立配置/临时目录），录制引擎用本地 stub。
// 录播服务已是纯本机 API 版（不再托管网页、不再启动合并面板反代），故不再起合并面板 stub。
// 不触碰用户正在运行的 8080/8081 实例，也不读写用户的录制目录。
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { fork, execFile, spawnSync } = require('child_process');

const SERVER = path.join(__dirname, '..', 'server.js');
const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function req(port, urlPath, { method = 'GET', headers = {}, body, host, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (host) h.Host = host;
    const r = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.setTimeout(timeoutMs, () => r.destroy(new Error('request timeout')));
    if (body !== undefined) r.write(typeof body === 'string' ? body : JSON.stringify(body));
    r.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 15000, stepMs = 100) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor 超时');
    await sleep(stepMs);
  }
}

// ---- 录制引擎上游 stub ----
function startEngineStub() {
  const state = {
    counts: { list: 0, history: 0, stream: 0, other: 0, metrics: 0 },
    listDelayMs: 0,
    historyDelayMs: 0,
    streamUrl: null, // null = 指向 stub 自己的 404 地址
    lastTokens: []
  };
  const recorder = {
    id: 'room1', providerId: 'DouYin', channelId: '123', remarks: '测试主播',
    state: 'idle', liveInfo: null, recordHandle: null, extra: {}, disableAutoCheck: false
  };
  const srv = http.createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://x');
    const send = (obj, status = 200) => {
      rs.writeHead(status, { 'Content-Type': 'application/json' });
      rs.end(JSON.stringify(obj));
    };
    if (u.pathname === '/recorder/list') {
      state.counts.list++;
      setTimeout(() => send({ payload: { data: [recorder], pagination: { total: 1 } } }), state.listDelayMs);
      return;
    }
    if (u.pathname === '/record-history/list') {
      state.counts.history++;
      setTimeout(() => send({ data: [], pagination: { total: 0 } }), state.historyDelayMs);
      return;
    }
    if (/^\/recorder\/[^/]+\/stream$/.test(u.pathname)) {
      state.counts.stream++;
      return send({ payload: { url: state.streamUrl || `http://127.0.0.1:${srv.address().port}/dead.flv` } });
    }
    if (u.pathname === '/') return send({ ok: true });
    // 真实引擎 /metrics 直接返回普通对象（不包 payload），stub 保持一致
    if (u.pathname === '/metrics') {
      state.counts.metrics++;
      return send({
        ok: true,
        engine: 'video-merger-recorder',
        version: '1.0.0',
        pid: 4321,
        uptimeMs: 123456,
        rssMB: 88.8,
        heapUsedMB: 40.5,
        eventLoopDelayP99Ms: 12.3,
        rooms: 3,
        recording: 1,
        backoffRooms: 0,
        historyRevision: 7,
        historyEpoch: 'test-epoch'
      });
    }
    state.counts.other++;
    send({ payload: {} });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ srv, state, port: srv.address().port }));
  });
}

// ---- 录制文件名：间隔 31 分钟，保证不被并成一场 ----
function sessionFileName(i, ext = '.mp4', title = '测试标题') {
  const d = new Date(2026, 10, 1, 12, 0, 0, 0); // 2026-11-01 12:00:00
  d.setTime(d.getTime() + i * 31 * 60 * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}-000 ${title}${i}${ext}`;
}

function onPath(cmd) {
  try {
    const r = spawnSync(cmd, ['-version'], { timeout: 10000, windowsHide: true, stdio: 'ignore' });
    return !r.error && r.status === 0;
  } catch (e) {
    return false;
  }
}

// 测试用二进制发现：ffmpeg 优先取 App 自带的 @ffmpeg-installer/ffmpeg（可用 RECORDING_CONSOLE_TEST_FFMPEG 覆盖）；
// ffprobe 探测 PATH（没有则 null，调用方自行 skip）。
function findFfmpeg() {
  let ffmpeg = null;
  // 本地诊断用：RECORDING_CONSOLE_TEST_FFMPEG 指定别的 ffmpeg（例如系统 PATH 里更新的构建），默认不设置
  if (process.env.RECORDING_CONSOLE_TEST_FFMPEG && fs.existsSync(process.env.RECORDING_CONSOLE_TEST_FFMPEG)) ffmpeg = process.env.RECORDING_CONSOLE_TEST_FFMPEG;
  if (!ffmpeg) try {
    const p = require('@ffmpeg-installer/ffmpeg').path;
    if (p && fs.existsSync(p)) ffmpeg = p;
  } catch (e) {
    /* 没装 @ffmpeg-installer 就继续找本机 */
  }
  if (!ffmpeg) return null;
  const ffprobe = onPath('ffprobe') ? 'ffprobe' : null;
  return { ffmpeg, ffprobe };
}

function runFfmpeg(ffmpeg, args) {
  return new Promise((resolve, reject) => {
    execFile(ffmpeg, args, { timeout: 60000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`ffmpeg 失败：${stderr || err.message}`));
      resolve();
    });
  });
}

// 录播服务已改为纯本机 API（不再托管网页、不再启动合并面板反代）：
// 仍保留一个 mergerProxy 端口配置，专门用来断言「即使配置里写了也不会监听」。
// ---- 起被测服务 ----
// opts: { token, fileCount, files:[{name,content}], historyIntervalMs, listDelayMs, historyDelayMs, ffmpeg:{ffmpeg,ffprobe} }
async function startDashboard(opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'landash-test-'));
  const ownerDir = path.join(tmp, 'record', 'DouYin', '测试主播');
  fs.mkdirSync(ownerDir, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'merged'), { recursive: true });
  const fixtureContent = Buffer.from(Array.from({ length: 100 }, (_, i) => i)); // 0..99，便于断言 Range
  const baseTime = new Date(2026, 10, 1, 12, 0, 0, 0).getTime();
  // mtime 必须贴近文件名里的录制时间：真实录制文件就是这样，
  // 否则扫描归并会把所有夹具并成一场（endMs 取 mtime）
  const setTimes = (file, i) => {
    const t = new Date(baseTime + i * 31 * 60 * 1000 + 5000);
    fs.utimesSync(file, t, t);
  };
  const files = [];
  if (opts.files) {
    for (let i = 0; i < opts.files.length; i++) {
      const f = opts.files[i];
      const full = path.join(ownerDir, f.name);
      if (f.srcPath) fs.copyFileSync(f.srcPath, full); // 大夹具走文件复制，不进内存
      else fs.writeFileSync(full, f.content);
      setTimes(full, i);
      files.push({ name: f.name, path: full, content: f.content || null });
    }
  } else {
    const count = opts.fileCount || 1;
    for (let i = 0; i < count; i++) {
      const name = sessionFileName(i);
      const full = path.join(ownerDir, name);
      fs.writeFileSync(full, fixtureContent);
      setTimes(full, i);
      files.push({ name, path: full, content: fixtureContent });
    }
  }

  const engineStub = await startEngineStub();
  engineStub.state.listDelayMs = opts.listDelayMs || 0;
  engineStub.state.historyDelayMs = opts.historyDelayMs || 0;

  // 运行时配置：ffmpeg/ffprobe 路径直接写进临时 config.json（运行时字段，不再走旧桌面端配置）
  const runtimeBins = {};
  if (opts.ffmpeg && opts.ffmpeg.ffmpeg) runtimeBins.ffmpegPath = opts.ffmpeg.ffmpeg;
  if (opts.ffmpeg && opts.ffmpeg.ffprobe) runtimeBins.ffprobePath = opts.ffmpeg.ffprobe;

  const port = await freePort();
  const proxyPort = await freePort();
  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    port, host: '127.0.0.1',
    auth: { token: opts.token || '' },
    ...runtimeBins,
    engine: { base: `http://127.0.0.1:${engineStub.port}`, timeoutMs: 5000, token: opts.engineToken || '' },
    recordRoots: [path.join(tmp, 'record', 'DouYin')],
    mergedDir: path.join(tmp, 'merged'),
    sessionGapMs: 30 * 60 * 1000,
    merger: { base: 'http://127.0.0.1:1' },
    mergerProxy: { enabled: true, port: proxyPort },
    cacheDir: path.join(tmp, 'cache'),
    scanIntervalMs: 5000,
    historyIntervalMs: opts.historyIntervalMs ?? 600000,
    hls: { idleTimeoutMs: 90000, listSize: 12, segmentSeconds: 1, copyOnly: true, transcodeFallback: false, ...(opts.hls || {}) },
    remuxConcurrency: 2
  }));

  const proc = fork(SERVER, [], {
    env: { ...process.env, RECORDING_CONSOLE_CONFIG: cfgPath },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    windowsHide: true
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (d) => (stdout += d.toString()));
  proc.stderr.on('data', (d) => (stderr += d.toString()));

  const authHeaders = opts.token ? { 'x-token': opts.token } : {};
  const api = (p, o = {}) => req(port, p, { ...o, headers: { ...authHeaders, ...(o.headers || {}) } });
  await waitFor(async () => {
    if (proc.exitCode !== null) throw new Error(`服务提前退出 code=${proc.exitCode}\n${stderr}`);
    const r = await api('/api/health', { timeoutMs: 2000 });
    return r.status === 200;
  }, 20000);

  const handle = {
    port, proxyPort, tmp, ownerDir, files, proc, api,
    engineState: engineStub.state,
    engineStubSrv: engineStub.srv,
    getStdout: () => stdout, getStderr: () => stderr,
    async stop() {
      // 先记下 ffmpeg 子进程：proc.kill 在 Windows 上是强杀，不会触发被测服务的清理逻辑，
      // 测试脚手架自己兜底杀干净，避免旧代码用例留下孤儿
      const pids = await ffmpegChildren(proc.pid).catch(() => []);
      if (proc.exitCode === null) {
        proc.kill();
        await waitFor(async () => proc.exitCode !== null, 5000).catch(() => {});
      }
      for (const p of pids) {
        if (pidAlive(p)) { try { process.kill(p); } catch (e) { /* ignore */ } }
      }
      try { proc.channel && proc.disconnect(); } catch (e) { /* ignore */ }
      await new Promise((r) => engineStub.srv.close(r));
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  };
  return handle;
}

// 查询某进程的 ffmpeg 子进程 PID 列表（Windows CIM）
function ffmpegChildren(pid) {
  return new Promise((resolve) => {
    execFile(PS, ['-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid} AND Name='ffmpeg.exe'").ProcessId`
    ], { timeout: 15000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(String(stdout || '').split(/\s+/).map((s) => parseInt(s, 10)).filter((n) => Number.isFinite(n)));
    });
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { req, freePort, sleep, waitFor, startDashboard, sessionFileName, findFfmpeg, runFfmpeg, ffmpegChildren, pidAlive, fixtureBytes: () => Buffer.from(Array.from({ length: 100 }, (_, i) => i)) };