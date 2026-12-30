'use strict';
/**
 * 视频合并 App 面板的「同源反代」。
 *
 * 为什么不直接 iframe 它的 9820？
 *   面板自带的 #token= 免登录有个竞态：页面末尾会立刻 updateStatus()/startPolling()，
 *   这时 authToken 还是空的 → /api/status 返回 401 → 面板把 token 清掉并弹回登录页，
 *   随后才回来的 auth-status 已经来不及了。结果就是「带着 token 也进不去」。
 *
 * 这里不改 App 本身，只是把它的页面原样转发出来，并做两件事：
 *   1) 转发 /api/* 时在服务端补上正确的 X-Token（客户端发空也不会 401）
 *   2) 在 HTML 头部注入一小段脚本，先把 token 写进 localStorage/cookie，
 *      这样面板的 loadToken() 一开始就能拿到，authToken 从头就是对的
 */
const http = require('http');
const cfg = require('./config');

function injectToken(html, token) {
  if (!token) return html;
  const js =
    '(function(){var t=' +
    JSON.stringify(token) +
    ';try{localStorage.setItem("vmToken",t);}catch(e){}' +
    'try{document.cookie="vmToken="+encodeURIComponent(t)+";path=/;max-age=31536000";}catch(e){}})();';
  const tag = `<script>${js}</script>`;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => m + tag);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => m + tag);
  return tag + html;
}

// 写请求同源校验：浏览器发出的跨站写请求会带 Origin / Referer / Sec-Fetch-Site。
// 主服务（server.js）与反代共用这套判定：
//   - 带 Origin：Origin 的 host（含端口）必须等于请求的 Host
//   - 带 Sec-Fetch-Site：只允许 same-origin / none
//   - 没 Origin 但带 Referer：同样校验 Referer 的 host
//   - 三个头都没有（curl / 测试 helper）：放行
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

// Set-Cookie 可能来自上游（如合并面板自己的 vmToken），追加而不是覆盖。
function appendSetCookie(headers, cookie) {
  if (!cookie) return headers;
  const prev = headers['set-cookie'];
  headers['set-cookie'] = prev === undefined ? [cookie] : (Array.isArray(prev) ? prev : [prev]).concat(cookie);
  return headers;
}

function createProxyServer(guards = {}) {
  return http.createServer((req, res) => {
    const rejectJson = (status, error) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error }));
    };
    // 与主服务同一套门禁：Host 校验 + 跨站写保护 + 鉴权（主服务免登录时同样放行）
    if (guards.hostAllowed && !guards.hostAllowed(req)) {
      return rejectJson(403, 'Host 不被允许');
    }
    if (!sameOriginWriteAllowed(req)) {
      return rejectJson(403, '跨站写请求被拒绝');
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://localhost');
    } catch (e) {
      return rejectJson(400, '请求地址不合法');
    }
    if (guards.authorized && !guards.authorized(req, parsedUrl)) {
      return rejectJson(401, '需要访问口令');
    }
    // 经 header/query 口令认证通过（且请求里还没有合法 cookie）时补发 dash_token，
    // 这样面板 iframe 换到反代端口时仍带着口令（Cookie 不区分端口，同 host 共享）。
    const authCookie = typeof guards.authCookie === 'function' ? guards.authCookie(req) : null;
    const mc = cfg.mergerConfig();
    let target;
    try {
      target = new URL(mc.base);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('合并面板地址不合法：' + mc.base);
    }

    const headers = { ...req.headers };
    headers.host = target.host;
    delete headers['accept-encoding']; // 避免拿到 gzip 再注入时长度对不上
    if (mc.token) headers['x-token'] = mc.token;

    const url = req.url || '/';
    const looksHtml =
      req.method === 'GET' && (url === '/' || url.startsWith('/?') || /^\/[^?]*\.html(\?|$)/.test(url));

    const upstream = http.request(
      {
        host: target.hostname,
        port: target.port || 80,
        path: url,
        method: req.method,
        headers
      },
      (ures) => {
        ures.on('error', () => {
          if (res.destroyed || res.writableEnded) return;
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('读取视频合并面板响应失败');
          } else {
            res.destroy();
          }
        });
        const ct = String(ures.headers['content-type'] || '');
        if (looksHtml && ct.includes('text/html')) {
          const chunks = [];
          ures.on('data', (c) => chunks.push(c));
          ures.on('end', () => {
            if (res.destroyed || res.writableEnded) return;
            const html = injectToken(Buffer.concat(chunks).toString('utf8'), mc.token);
            const out = Buffer.from(html, 'utf8');
            const h = { ...ures.headers };
            delete h['content-length'];
            delete h['content-encoding'];
            delete h['transfer-encoding'];
            delete h['x-frame-options'];
            delete h['content-security-policy'];
            h['content-length'] = String(out.length);
            h['cache-control'] = 'no-store';
            appendSetCookie(h, authCookie);
            res.writeHead(ures.statusCode || 200, h);
            res.end(out);
          });
          return;
        }
        // 非 HTML 响应原样透传（CSP/XFO 只在需要 iframe 的 HTML 上剥离）
        const h = { ...ures.headers };
        appendSetCookie(h, authCookie);
        res.writeHead(ures.statusCode || 200, h);
        ures.pipe(res);
      }
    );

    upstream.on('error', (e) => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('连不上视频合并面板（' + mc.base + '）：' + e.message);
      } else {
        res.destroy();
      }
    });

    // 客户端提前断开（关页面/切走）时销毁上游请求，避免连接泄漏；正常结束时 res.writableEnded 为 true
    res.on('close', () => {
      if (!res.writableEnded) {
        try {
          upstream.destroy();
        } catch (e) {
          /* ignore */
        }
      }
    });
    req.on('error', () => {
      try {
        upstream.destroy();
      } catch (e) {
        /* ignore */
      }
    });

    req.pipe(upstream);
  });
}

module.exports = { createProxyServer, injectToken, sameOriginWriteAllowed, appendSetCookie };
