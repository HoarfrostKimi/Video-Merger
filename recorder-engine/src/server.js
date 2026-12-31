// server.js - 无头录制引擎的本地 HTTP 接口（兼容 recording-console/src/blt.js 使用的 biliLive-tools 子集）
import http from 'node:http';

const MAX_BODY = 2 * 1024 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data === undefined ? null : data));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

// 防 DNS rebinding：只接受回环 Host（浏览器无法伪造 Host 头指向本机）
function isLocalHostHeader(raw) {
  const value = String(raw || '').trim();
  if (!value) return false;
  let name = value;
  if (name.startsWith('[')) {
    const end = name.indexOf(']');
    if (end < 0) return false;
    name = name.slice(1, end);
  } else {
    name = name.split(':')[0];
  }
  const lower = name.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';
}

/**
 * @param {object} engine createEngine() 返回值
 * @param {object} opts { token, log }
 */
export function createEngineServer(engine, { token, log = () => {}, onShutdown = null } = {}) {
  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { message: '无效请求地址' });
      return;
    }
    const p = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (!isLocalHostHeader(req.headers.host)) {
      sendJson(res, 403, { message: 'Forbidden host' });
      return;
    }
    // 健康检查只返回最小存活信息且不要求口令（recording-console 探活只 fetch 根路径）；其余接口校验 Authorization
    if (p === '/' && method === 'GET') {
      sendJson(res, 200, engine.ping());
      return;
    }
    if (token) {
      const auth = String(req.headers.authorization || '').trim();
      if (auth !== token) {
        sendJson(res, 401, { message: 'Unauthorized' });
        return;
      }
    }

    try {
      if (p === '/reload' && method === 'POST') {
        await engine.reloadConfig();
        sendJson(res, 200, { ok: true });
        return;
      }
      if (p === '/metrics' && method === 'GET') {
        sendJson(res, 200, engine.getMetrics());
        return;
      }
      if (p === '/shutdown' && method === 'POST') {
        sendJson(res, 200, { ok: true })
        if (typeof onShutdown === 'function') setTimeout(() => onShutdown(), 80);
        return;
      }

      // ---- 直播历史 ----
      if (p === '/record-history/list' && method === 'GET') {
        const roomId = url.searchParams.get('room_id') || '';
        const platform = url.searchParams.get('platform') || '';
        const page = Number(url.searchParams.get('page')) || 1;
        const pageSize = Number(url.searchParams.get('pageSize')) || 100;
        const sinceRev = url.searchParams.get('sinceRev');
        const result = engine.history.queryRecordsByRoomAndPlatform({ room_id: roomId, platform, page, pageSize, sinceRev });
        sendJson(res, 200, result);
        return;
      }

      // ---- 录制器管理 ----
      if (p === '/recorder/list' && method === 'GET') {
        const params = Object.fromEntries(url.searchParams.entries());
        sendJson(res, 200, { payload: engine.listRecorders(params) });
        return;
      }

      if (p === '/recorder/add' && method === 'POST') {
        const body = await readJsonBody(req);
        const data = await engine.addRecorder(body);
        sendJson(res, 200, { payload: data });
        return;
      }

      if (p === '/recorder/manager/resolve-channel' && (method === 'GET' || method === 'POST')) {
        let input = url.searchParams.get('url') || '';
        if (!input && method === 'POST') {
          const body = await readJsonBody(req);
          input = body?.url || '';
        }
        const info = await engine.resolveChannel(input);
        sendJson(res, 200, { payload: info });
        return;
      }

      if (p === '/recorder/manager/live-info' && method === 'POST') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body?.ids) ? body.ids : [];
        const list = [];
        for (const id of ids) {
          const r = engine.manager.getRecorder(id);
          if (!r || typeof r.getLiveInfo !== 'function') continue;
          try {
            const info = await r.getLiveInfo();
            list.push({ ...info, channelId: r.channelId });
          } catch { /* 单个房间查询失败不影响其它 */ }
        }
        sendJson(res, 200, { payload: list });
        return;
      }

      const recRoute = p.match(/^\/recorder\/([^/]+)(?:\/(start|stop|cut|stream))?$/);
      if (recRoute) {
        const id = decodeURIComponent(recRoute[1]);
        const action = recRoute[2];
        if (action) {
          if (method !== 'POST') {
            sendJson(res, 405, { message: 'Method Not Allowed' });
            return;
          }
          if (action === 'start') {
            await engine.startRecord(id);
            sendJson(res, 200, { payload: null });
            return;
          }
          if (action === 'stop') {
            await engine.stopRecord(id);
            sendJson(res, 200, { payload: null });
            return;
          }
          if (action === 'cut') {
            await engine.cutRecord(id);
            sendJson(res, 200, { payload: null });
            return;
          }
          if (action === 'stream') {
            const streamUrl = await engine.getStreamUrl(id);
            sendJson(res, 200, { payload: { url: streamUrl } });
            return;
          }
        }
        if (method === 'GET') {
          sendJson(res, 200, { payload: engine.getRawRoom(id) });
          return;
        }
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          const data = await engine.updateRecorder({ id, ...body });
          sendJson(res, 200, { payload: data });
          return;
        }
        if (method === 'DELETE') {
          const removeHistory = url.searchParams.get('removeHistory') === 'true';
          await engine.removeRecorder(id, removeHistory);
          sendJson(res, 200, { payload: null });
          return;
        }
        sendJson(res, 405, { message: 'Method Not Allowed' });
        return;
      }

      sendJson(res, 404, { message: 'Not Found' });
    } catch (e) {
      const message = e?.message || String(e);
      log('error', `${method} ${p} -> ${message}`);
      sendJson(res, 500, { message });
    }
  });

  return server;
}
