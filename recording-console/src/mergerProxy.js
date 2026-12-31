'use strict';
/**
 * 写请求同源校验（主服务 server.js 与测试共用）。
 *
 * 合并面板的同源反代（8081）与旧合并接口转发已移除，这里只保留门禁判定：
 * 浏览器发出的跨站写请求会带 Origin / Referer / Sec-Fetch-Site：
 *   - 带 Sec-Fetch-Site：只允许 same-origin / none
 *   - 带 Origin：Origin 的 host（含端口）必须等于请求的 Host
 *   - 没 Origin 但带 Referer：同样校验 Referer 的 host
 *   - 三个头都没有（curl / 测试 helper）：放行
 *   - GET / HEAD / OPTIONS 一律放行
 */
function normalizeHost(value) {
  try {
    return new URL(String(value)).host.toLowerCase();
  } catch (e) {
    return null;
  }
}

function requestHost(req) {
  const raw = String((req && req.headers && req.headers.host) || '').trim();
  if (!raw) return null;
  return normalizeHost('http://' + raw) || raw.toLowerCase();
}

function sameOriginWriteAllowed(req) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const headers = (req && req.headers) || {};
  const expected = requestHost(req);
  if (headers['sec-fetch-site'] !== undefined) {
    const site = String(headers['sec-fetch-site']).trim().toLowerCase();
    if (site !== 'same-origin' && site !== 'none') return false;
  }
  const origin = headers.origin;
  if (origin !== undefined && String(origin).trim() !== '') {
    const originHost = normalizeHost(String(origin).trim());
    return !!expected && !!originHost && originHost === expected;
  }
  const referer = headers.referer;
  if (referer !== undefined && String(referer).trim() !== '') {
    const refererHost = normalizeHost(String(referer).trim());
    return !!expected && !!refererHost && refererHost === expected;
  }
  return true;
}

module.exports = { sameOriginWriteAllowed };
