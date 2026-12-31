// index.js - 无头录制引擎入口：解析参数/环境变量，启动引擎与本地 HTTP 服务，写 daemon.json
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from './engine.js';
import { createEngineServer } from './server.js';
import { ensureDir, writeJsonAtomic } from './store.js';

const VERSION = '1.0.0';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      out[arg.slice(2)] = argv[++i];
    } else {
      out[arg.slice(2)] = 'true';
    }
  }
  return out;
}

function redact(text) {
  return String(text)
    .replace(/(cookie["'\s:=]+)([^"',;\s]{8,})/gi, '$1***')
    .replace(/(authorization["'\s:=]+)([^"',;\s]{8,})/gi, '$1***');
}

const args = parseArgs(process.argv.slice(2));
const dataDir = path.resolve(
  args['data-dir'] || process.env.VM_RECORDER_DATA_DIR || path.join(os.homedir(), '.video-merger-recorder')
);
const appConfigPath = path.resolve(
  args['app-config'] || process.env.VM_APP_CONFIG_PATH || path.join(path.dirname(dataDir), 'config.json')
);
const ffmpegPath = args.ffmpeg || process.env.VM_FFMPEG_PATH || 'ffmpeg';
const secretsPath = args.secrets || process.env.VM_RECORDER_SECRETS || path.join(dataDir, 'secrets.json');
const ffprobePath = args.ffprobe || process.env.VM_FFPROBE_PATH || undefined;
const bililivePath = args.bililive || process.env.VM_BILILIVE_PATH || undefined;
const mesioPath = args.mesio || process.env.VM_MESIO_PATH || undefined;
const port = Number(args.port || process.env.VM_RECORDER_PORT) || 0;
const token = args.token || process.env.VM_RECORDER_TOKEN || '';
const logDir = path.join(dataDir, 'logs');
const DEBUG_ENABLED = process.env.VM_RECORDER_DEBUG === '1';
const LOG_RETENTION_DAYS = 14;
const LOG_FLUSH_DELAY_MS = 400;
const LOG_FLUSH_BYTES = 64 * 1024;

ensureDir(dataDir);
ensureDir(logDir);

// ---- 异步日志管道：录制中不再每行同步写盘；debug 默认丢弃（VM_RECORDER_DEBUG=1 才落盘） ----
let logFile = null;
let logDate = '';
let logQueue = [];
let logQueueBytes = 0;
let logTimer = null;
let logChain = Promise.resolve();
let lastPruneAt = 0;

function pruneOldLogs(now = Date.now()) {
  if (now - lastPruneAt < 60 * 60 * 1000) return;
  lastPruneAt = now;
  const maxAgeMs = LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  try {
    for (const name of fs.readdirSync(logDir)) {
      if (!/^engine-.*\.log(\.\d+)?$/.test(name)) continue;
      const full = path.join(logDir, name);
      try {
        if (now - fs.statSync(full).mtimeMs > maxAgeMs) fs.unlinkSync(full);
      } catch { /* 单文件清理失败不影响其它 */ }
    }
  } catch { /* ignore */ }
}

function ensureLogFile() {
  const day = new Date().toISOString().slice(0, 10);
  if (logFile && day === logDate) return logFile;
  logDate = day;
  logFile = path.join(logDir, `engine-${day}.log`);
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 5 * 1024 * 1024) {
      try { fs.renameSync(logFile, `${logFile}.1`); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  pruneOldLogs();
  return logFile;
}

function appendLogLines(lines) {
  if (!lines.length) return logChain;
  const file = ensureLogFile();
  const chunk = lines.join('\n') + '\n';
  logChain = logChain
    .then(() => fs.promises.appendFile(file, chunk, 'utf8'))
    .catch(() => { /* 日志写失败不影响录制 */ });
  return logChain;
}

function flushLogs() {
  if (logTimer) {
    clearTimeout(logTimer);
    logTimer = null;
  }
  if (!logQueue.length) return logChain;
  const lines = logQueue;
  logQueue = [];
  logQueueBytes = 0;
  return appendLogLines(lines);
}

function scheduleLogFlush() {
  if (logTimer) return;
  logTimer = setTimeout(() => {
    logTimer = null;
    void flushLogs();
  }, LOG_FLUSH_DELAY_MS);
  if (typeof logTimer.unref === 'function') logTimer.unref();
}

async function flushLogsNow() {
  await flushLogs();
  await logChain;
}

function flushLogsSync() {
  if (logTimer) {
    clearTimeout(logTimer);
    logTimer = null;
  }
  if (!logQueue.length) return;
  const lines = logQueue;
  logQueue = [];
  logQueueBytes = 0;
  try {
    fs.appendFileSync(ensureLogFile(), lines.join('\n') + '\n', 'utf8');
  } catch { /* ignore */ }
}

function log(level, msg) {
  if (level === 'debug' && !DEBUG_ENABLED) return;
  const line = `${new Date().toISOString()} [${level}] ${redact(msg)}`;
  logQueue.push(line);
  logQueueBytes += Buffer.byteLength(line) + 1;
  if (logQueue.length >= 200 || logQueueBytes >= LOG_FLUSH_BYTES) {
    void flushLogs();
  } else {
    scheduleLogFlush();
  }
  if (level !== 'debug') {
    try { console.log(line); } catch { /* ignore */ }
  }
}
try { process.stdout.on('error', () => {}); } catch { /* ignore */ }
try { process.stderr.on('error', () => {}); } catch { /* ignore */ }

process.on('uncaughtException', (err) => {
  log('error', `uncaughtException: ${err?.stack || err}`);
  flushLogsSync();
});
process.on('unhandledRejection', (err) => log('error', `unhandledRejection: ${err?.stack || err}`));

const daemonFile = path.join(dataDir, 'daemon.json');

async function main() {
  log('info', `启动录制引擎 v${VERSION}（dataDir=${dataDir}, appConfig=${appConfigPath}）`);
  const engine = await createEngine({ appConfigPath, dataDir, secretsPath, ffmpegPath, ffprobePath, bililivePath, mesioPath, log });
  let triggerShutdown = null;
  const server = createEngineServer(engine, { token, log, onShutdown: () => triggerShutdown?.('http-shutdown') });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  let entryMtimeMs;
  try { entryMtimeMs = Math.round(fs.statSync(process.argv[1]).mtimeMs); } catch { /* ignore */ }
  writeJsonAtomic(daemonFile, {
    port: actualPort,
    host: '127.0.0.1',
    token,
    pid: process.pid,
    version: VERSION,
    entryMtimeMs,
    startedAt: Date.now(),
    appConfigPath,
    dataDir
  });
  log('info', `录制引擎就绪：http://127.0.0.1:${actualPort}（pid=${process.pid}）`);
  // 主进程用这行判断是否启动成功，格式不要改
  process.stdout.write(`__RECORDER_ENGINE_READY__ ${JSON.stringify({ port: actualPort, host: '127.0.0.1' })}\n`);

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    log('info', `收到 ${signal}，正在停止录制并退出`);
    try {
      await engine.shutdown();
    } catch (e) {
      log('error', `shutdown 出错：${e?.message || e}`);
    }
    try {
      // 只有文件里仍是本进程时才清理，避免误删新实例的 daemon.json
      const cur = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
      if (cur && cur.pid === process.pid) fs.unlinkSync(daemonFile);
    } catch { /* ignore */ }
    await flushLogsNow();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  triggerShutdown = shutdown;
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // 父进程退出/管道关闭不应让常驻录播进程崩溃
  process.on('SIGHUP', () => {});
  process.stdin?.on?.('error', () => {});
  process.stdin?.resume?.();
}

if (!token) {
  log('warn', '未提供访问 token，录制引擎仅监听回环地址');
}

main().catch((e) => {
  log('error', `启动失败：${e?.stack || e}`);
  flushLogsSync();
  process.exit(1);
});
