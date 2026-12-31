// store.js - 录音数据目录的 JSON 持久化：rooms.json / state.json / history.jsonl（原子写，损坏备份）
import fs from 'node:fs';
import path from 'node:path';

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    return data === null ? fallback : data;
  } catch (e) {
    // 配置损坏时先留现场再回退默认值，避免静默覆盖用户配置
    try {
      if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.corrupt-${Date.now()}.bak`);
    } catch { /* ignore */ }
    return fallback;
  }
}

export function writeJsonAtomic(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function createRoomsStore(dataDir) {
  const file = path.join(dataDir, 'rooms.json');
  let rooms = [];
  const raw = readJson(file, null);
  if (Array.isArray(raw)) rooms = raw;
  else if (raw && Array.isArray(raw.rooms)) rooms = raw.rooms;

  const save = () => {
    writeJsonAtomic(file, { version: 1, updatedAt: Date.now(), rooms });
  };

  // 首次启动把导入的房间落盘，后续 API 改动都走 save
  if (!fs.existsSync(file)) save();

  return {
    file,
    list() {
      return rooms;
    },
    get(id) {
      return rooms.find((r) => r.id === id) || null;
    },
    add(room) {
      rooms.push(room);
      save();
      return room;
    },
    update(id, patch) {
      const room = rooms.find((r) => r.id === id);
      if (!room) return null;
      Object.assign(room, patch);
      save();
      return room;
    },
    remove(id) {
      const idx = rooms.findIndex((r) => r.id === id);
      if (idx === -1) return false;
      rooms.splice(idx, 1);
      save();
      return true;
    }
  };
}

/** 状态快照：防抖写入，进程崩溃时最多丢最近一拍；不作为核心数据源，重启后按实时内存重建。 */
export function createStateWriter(dataDir) {
  const file = path.join(dataDir, 'state.json');
  let timer = null;
  let pending = null;

  const flush = () => {
    timer = null;
    if (!pending) return;
    const snapshot = pending;
    pending = null;
    try {
      writeJsonAtomic(file, snapshot);
    } catch {
      /* 状态快照写失败不影响录制 */
    }
  };

  return {
    file,
    schedule(getSnapshot, delayMs = 800) {
      pending = getSnapshot();
      if (timer) return;
      timer = setTimeout(flush, delayMs);
      if (typeof timer.unref === 'function') timer.unref();
    },
    flushNow(getSnapshot) {
      pending = getSnapshot();
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      flush();
    },
    close() {
      if (timer) clearTimeout(timer);
      timer = null;
    }
  };
}
