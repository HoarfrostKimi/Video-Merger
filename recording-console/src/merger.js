'use strict';
const cfg = require('./config');

// 视频合并 App 的手机端接口：只做「读取 + 转发动作」，不改动 App 本身任何代码
async function call(pathname, { method = 'GET', body, timeoutMs = 15000 } = {}) {
  const mc = cfg.mergerConfig();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(mc.base + pathname, {
      method,
      headers: {
        'X-Token': mc.token || '',
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (e) {
      json = { raw: text };
    }
    if (!res.ok) {
      const err = new Error((json && (json.error || json.message)) || `合并面板返回 ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return json;
  } catch (e) {
    throw e;
  } finally {
    // 定时器必须覆盖到 body 读完，否则上游只回头部就能让请求永久挂起。
    clearTimeout(timer);
  }
}

const status = () => call('/api/status');
const groups = () => call('/api/groups', { timeoutMs: 30000 });
const scan = () => call('/api/scan', { method: 'POST', body: {}, timeoutMs: 60000 });
const merge = (key) => call('/api/merge', { method: 'POST', body: key ? { key } : {}, timeoutMs: 60000 });
const resetUpload = () => call('/api/upload/reset', { method: 'POST', body: {} });

async function ping() {
  const mc = cfg.mergerConfig();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(mc.base + '/api/status', { headers: { 'X-Token': mc.token || '' }, signal: ctrl.signal });
    await res.arrayBuffer().catch(() => {});
    clearTimeout(timer);
    return { ok: res.ok, status: res.status, base: mc.base, hasToken: !!mc.token };
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, status: 0, base: mc.base, hasToken: !!mc.token, error: e.message };
  }
}

module.exports = { call, status, groups, scan, merge, resetUpload, ping };
