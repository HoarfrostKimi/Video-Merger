// history.js - 录制历史：JSONL 追加写入，重启回放；兼容 recording-console/library.js 需要的字段
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './store.js';

function baseNameNoExt(file) {
  const base = path.basename(String(file || ''));
  const ext = path.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

export function createHistoryStore(dataDir) {
  ensureDir(dataDir);
  const file = path.join(dataDir, 'history.jsonl');
  /** @type {Map<number, object>} */
  const records = new Map();
  let nextId = 1;

  const append = (event) => {
    try {
      fs.appendFileSync(file, JSON.stringify(event) + '\n', 'utf8');
    } catch {
      /* 历史落盘失败不阻塞录制 */
    }
  };

  const apply = (event) => {
    if (!event || typeof event !== 'object') return;
    if (event.op === 'add' && event.record) {
      const rec = { ...event.record };
      records.set(rec.id, rec);
      if (Number.isFinite(rec.id) && rec.id >= nextId) nextId = rec.id + 1;
    } else if (event.op === 'update' && event.id != null) {
      const rec = records.get(event.id);
      if (rec) Object.assign(rec, event.patch || {});
    } else if (event.op === 'reset' && Array.isArray(event.records)) {
      records.clear();
      for (const rec of event.records) {
        records.set(rec.id, { ...rec });
        if (Number.isFinite(rec.id) && rec.id >= nextId) nextId = rec.id + 1;
      }
    }
  };

  if (fs.existsSync(file)) {
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          apply(JSON.parse(line));
        } catch {
          /* 单行损坏跳过，不影响其它历史 */
        }
      }
    } catch {
      /* 读取失败按空历史处理 */
    }
  }

  const update = (id, patch) => {
    const rec = records.get(id);
    if (!rec) return null;
    Object.assign(rec, patch);
    append({ op: 'update', id, patch });
    return rec;
  };

  const findRecord = ({ video_file, live_id }) => {
    let hit = null;
    for (const rec of records.values()) {
      if (video_file && rec.video_file !== video_file) continue;
      if (live_id !== undefined && live_id !== null && rec.live_id !== live_id) continue;
      if (!hit || rec.id > hit.id) hit = rec;
    }
    return hit;
  };

  const toClient = (rec) => ({
    id: rec.id,
    streamer_id: 0,
    room_id: rec.room_id,
    platform: rec.platform,
    name: rec.name,
    title: rec.title,
    live_start_time: rec.live_start_time,
    record_start_time: rec.record_start_time,
    record_end_time: rec.record_end_time,
    video_file: rec.video_file,
    video_filename: rec.video_filename,
    video_duration: rec.video_duration,
    live_id: rec.live_id,
    status: rec.status,
    error: rec.error || undefined,
    danma_num: null,
    interact_num: null
  });

  return {
    file,

    addWithStreamer(data) {
      const now = Date.now();
      const rec = {
        id: nextId++,
        room_id: String(data.room_id ?? ''),
        platform: String(data.platform ?? ''),
        name: data.name || '',
        title: data.title || '',
        live_start_time: data.live_start_time ?? null,
        record_start_time: data.record_start_time ?? now,
        record_end_time: null,
        video_file: data.video_file || '',
        video_filename: baseNameNoExt(data.video_file),
        video_duration: null,
        live_id: data.live_id ?? null,
        status: 'recording',
        error: null
      };
      records.set(rec.id, rec);
      append({ op: 'add', record: rec });
      return rec;
    },

    update(id, patch) {
      return update(id, patch);
    },

    /** 兼容旧命名（biliLive-tools 里就是拼错的 upadteLive）；按文件与 live_id 定位 */
    upadteLive(query, patch) {
      const rec = findRecord(query || {});
      if (!rec) return null;
      return update(rec.id, patch);
    },

    getRecord(query) {
      return findRecord(query || {});
    },

    queryRecordsByRoomAndPlatform({ room_id, platform, liveId, page = 1, pageSize = 100 } = {}) {
      const p = Math.max(1, Number(page) || 1);
      const size = Math.min(1000, Math.max(1, Number(pageSize) || 100));
      const list = [];
      for (const rec of records.values()) {
        if (String(rec.room_id) !== String(room_id)) continue;
        if (String(rec.platform) !== String(platform)) continue;
        if (liveId && rec.live_id !== liveId) continue;
        list.push(rec);
      }
      list.sort((a, b) => (b.record_start_time || 0) - (a.record_start_time || 0) || b.id - a.id);
      const start = (p - 1) * size;
      return {
        data: list.slice(start, start + size).map(toClient),
        pagination: { total: list.length, page: p, pageSize: size }
      };
    },

    removeRecords(room_id, platform) {
      for (const [id, rec] of records) {
        if (String(rec.room_id) === String(room_id) && String(rec.platform) === String(platform)) records.delete(id);
      }
      append({ op: 'reset', records: [...records.values()] });
    },

    /** 已结束但未闭合（崩溃/断电）的记录标记为 interrupted，避免重启后还显示“录制中” */
    markInterruptedOnStartup() {
      const stale = [];
      for (const rec of records.values()) {
        if (rec.status === 'recording') stale.push(rec);
      }
      for (const rec of stale) update(rec.id, { status: 'interrupted', error: '录制进程重启，录制未正常收尾' });
      return stale.length;
    },

    lastRecordTimes() {
      const map = new Map();
      for (const rec of records.values()) {
        const key = `${rec.platform}|${rec.room_id}`;
        const t = rec.record_start_time || 0;
        if (!map.has(key) || t > map.get(key)) map.set(key, t);
      }
      return map;
    }
  };
}
