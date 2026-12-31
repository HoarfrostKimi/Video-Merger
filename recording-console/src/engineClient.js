'use strict';
// 录制引擎 HTTP 客户端：把本地 recorder-engine 的 /recorder/*、/record-history/* 接口封装成方法。
const cfg = require('./config');

class EngineClientError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'EngineClientError';
    this.status = status;
    this.body = body;
  }
}

async function call(pathname, { method = 'GET', query, body, timeoutMs } = {}) {
  const c = cfg.get();
  const base = c.engine && typeof c.engine.base === 'string' ? c.engine.base : '';
  if (!base) throw new EngineClientError('录制引擎地址未配置', 0, null);
  let url;
  try {
    url = new URL(base + pathname);
  } catch {
    throw new EngineClientError(`录制引擎地址不合法（${base}）`, 0, null);
  }
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, String(v));
    }
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || c.engine.timeoutMs || 20000);
  let res;
  let text;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: cfg.passKey(),
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal
    });
    // 超时定时器覆盖到响应体读完，避免上游只回头部、body 卡住整个请求。
    text = await res.text();
  } catch (e) {
    clearTimeout(timer);
    throw new EngineClientError(`连不上录制引擎（${c.engine.base}）：${e.message}`, 0, null);
  }
  clearTimeout(timer);
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (e) {
    json = { raw: text };
  }
  if (!res.ok) {
    const msg = (json && (json.message || json.error)) || `录制引擎返回 ${res.status}`;
    throw new EngineClientError(msg, res.status, json);
  }
  if (json && Object.prototype.hasOwnProperty.call(json, 'payload')) return json.payload;
  return json;
}

async function listRecorders(extra = {}) {
  const payload = await call('/recorder/list', {
    query: { page: 1, pageSize: 500, sortField: 'state', sortDirection: 'desc', ...extra }
  });
  const list = (payload && payload.data) || [];
  return { list, total: (payload && payload.pagination && payload.pagination.total) || list.length };
}

async function getRecorder(id) {
  return call(`/recorder/${encodeURIComponent(id)}`);
}

async function resolve(url) {
  return call('/recorder/manager/resolve', { query: { url } });
}

async function resolveChannel(url) {
  return call('/recorder/manager/resolve-channel', { query: { url } });
}

async function addRecorder(args) {
  return call('/recorder/add', { method: 'POST', body: args });
}

async function updateRecorder(id, patch) {
  return call(`/recorder/${encodeURIComponent(id)}`, { method: 'PUT', body: patch });
}

async function removeRecorder(id, removeHistory = false) {
  return call(`/recorder/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    query: { removeHistory: removeHistory ? 'true' : 'false' }
  });
}

const startRecord = (id) => call(`/recorder/${encodeURIComponent(id)}/start`, { method: 'POST', body: {} });
const stopRecord = (id) => call(`/recorder/${encodeURIComponent(id)}/stop`, { method: 'POST', body: {} });
const cutRecord = (id) => call(`/recorder/${encodeURIComponent(id)}/cut`, { method: 'POST', body: {} });

async function getStreamUrl(id) {
  const payload = await call(`/recorder/${encodeURIComponent(id)}/stream`, { method: 'POST', body: {} });
  return payload && payload.url ? payload.url : null;
}

async function liveInfo(ids, forceRequest = true) {
  return call('/recorder/manager/live-info', { method: 'POST', body: { ids, forceRequest } });
}

async function recordHistory(roomId, platform, { page = 1, pageSize = 100, startTime, endTime, sinceRev } = {}) {
  const json = await call('/record-history/list', {
    query: { room_id: roomId, platform, page, pageSize, startTime, endTime, sinceRev }
  });
  if (json && Array.isArray(json.data)) {
    return { list: json.data, pagination: json.pagination, revision: json.revision, epoch: json.epoch };
  }
  return { list: [], pagination: null };
}

/** 引擎运行指标（/metrics 直接返回普通对象，不走 { payload } 包装）。 */
async function getMetrics() {
  return call('/metrics');
}

async function ping() {
  const base = cfg.get().engine && cfg.get().engine.base;
  if (!base) return { ok: false, status: 0, error: '录制引擎地址未配置' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(base + '/', { signal: ctrl.signal });
    // 不消费响应体会占住连接；这里读掉（通常很小）再返回状态。
    await res.arrayBuffer().catch(() => {});
    clearTimeout(timer);
    return { ok: res.ok, status: res.status };
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, status: 0, error: e.message };
  }
}

module.exports = {
  EngineClientError,
  call,
  listRecorders,
  getRecorder,
  resolve,
  resolveChannel,
  addRecorder,
  updateRecorder,
  removeRecorder,
  startRecord,
  stopRecord,
  cutRecord,
  getStreamUrl,
  liveInfo,
  recordHistory,
  getMetrics,
  ping
};
