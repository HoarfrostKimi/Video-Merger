'use strict';
// 回归测试脚手架：起真实 server.js（独立端口/独立配置/临时目录），blt 与合并面板用本地 stub。
// 不触碰用户正在运行的 8080/8081 实例，也不读写用户的录制目录。
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { fork, execFile } = require('child_process');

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

// ---- blt 上游 stub ----
function startBltStub() {
  const state = {
    counts: { list: 0, history: 0, stream: 0, other: 0 },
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
    state.counts.other++;
    send({ payload: {} });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ srv, state, port: srv.address().port }));
  });
}

// ---- 合并面板 stub ----
function startMergerStub() {
  const state = { counts: 0, lastToken: null };
  const srv = http.createServer((rq, rs) => {
    state.counts++;
    state.lastToken = rq.headers['x-token'] || null;
    if (rq.url.startsWith('/api/status')) {
      rs.writeHead(200, { 'Content-Type': 'application/json' });
      return rs.end(JSON.stringify({ ok: true, tasks: [] }));
    }
    rs.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' });
    rs.end('<html><head><title>panel</title></head><body>merger-panel</body></html>');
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

function findFfmpeg() {
  const home = os.homedir();
  const bin = path.join(home, 'AppData', 'Local', 'Programs', 'biliLive-tools', 'resources', 'app.asar.unpacked', 'resources', 'bin');
  const ffmpeg = path.join(bin, 'ffmpeg.exe');
  const ffprobe = path.join(bin, 'ffprobe.exe');
  if (fs.existsSync(ffmpeg) && fs.existsSync(ffprobe)) return { ffmpeg, ffprobe };
  return null;
}

function runFfmpeg(ffmpeg, args) {
  return new Promise((resolve, reject) => {
    execFile(ffmpeg, args, { timeout: 60000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`ffmpeg 失败：${stderr || err.message}`));
      resolve();
    });
  });
}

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

  const blt = await startBltStub();
  const merger = await startMergerStub();
  blt.state.listDelayMs = opts.listDelayMs || 0;
  blt.state.historyDelayMs = opts.historyDelayMs || 0;

  const appCfgPath = path.join(tmp, 'appConfig.json');
  fs.writeFileSync(appCfgPath, JSON.stringify(opts.ffmpeg ? { ffmpegPath: opts.ffmpeg.ffmpeg, ffprobePath: opts.ffmpeg.ffprobe } : {}));
  const mergerCfgPath = path.join(tmp, 'merger-config.json');
  fs.writeFileSync(mergerCfgPath, JSON.stringify({ controlPort: merger.port, controlPassword: 'merger-token' }));

  const port = await freePort();
  const proxyPort = await freePort();
  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    port, host: '127.0.0.1',
    auth: { token: opts.token || '' },
    blt: { base: `http://127.0.0.1:${blt.port}`, appConfigPath: appCfgPath, timeoutMs: 5000 },
    recordRoots: [path.join(tmp, 'record', 'DouYin')],
    mergedDir: path.join(tmp, 'merged'),
    sessionGapMs: 30 * 60 * 1000,
    merger: { base: 'http://127.0.0.1:1', configPaths: [mergerCfgPath] },
    mergerProxy: { enabled: true, port: proxyPort },
    cacheDir: path.join(tmp, 'cache'),
    scanIntervalMs: 5000,
    historyIntervalMs: opts.historyIntervalMs ?? 600000,
    hls: { idleTimeoutMs: 90000, listSize: 12, segmentSeconds: 1, copyOnly: true, transcodeFallback: false },
    remuxConcurrency: 2
  }));

  const proc = fork(SERVER, [], {
    env: { ...process.env, LAN_DASHBOARD_CONFIG: cfgPath },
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
    bltState: blt.state, mergerState: merger.state,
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
      await new Promise((r) => blt.srv.close(r));
      await new Promise((r) => merger.srv.close(r));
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