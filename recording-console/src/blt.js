'use strict';
const cfg = require('./config');

class BltError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'BltError';
    this.status = status;
    this.body = body;
  }
}

async function call(pathname, { method = 'GET', query, body, timeoutMs } = {}) {
  const c = cfg.get();
  const url = new URL(c.blt.base + pathname);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, String(v));
    }
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || c.blt.timeoutMs || 20000);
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
    throw new BltError(`连不上 biliLive-tools 桌面端（${c.blt.base}）：${e.message}`, 0, null);
  }
  clearTimeout(timer);
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (e) {
    json = { raw: text };
  }
  if (!res.ok) {
    const msg = (json && (json.message || json.error)) || `桌面端返回 ${res.status}`;
    throw new BltError(msg, res.status, json);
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

async function ping() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(cfg.get().blt.base + '/', { signal: ctrl.signal });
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
  BltError,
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
  ping
};
