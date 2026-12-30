'use strict';
// 房间最后已知的主播名/头像。暂停监控后 biliLive-tools 不再返回 liveInfo，
// 靠这份本地缓存让卡片继续显示监控前的头像和名字（重启后也保留）。
const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const FILE = path.join(path.dirname(cfg.CONFIG_PATH), 'room-meta.json');

function load() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch (e) {
    return {};
  }
}

let data = load();
let saveTimer = null;

function key(providerId, channelId) {
  return `${providerId}|${String(channelId)}`;
}

function save() {
  try {
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, FILE);
  } catch (e) {
    /* 只读目录不影响运行 */
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    save();
  }, 300);
  if (saveTimer.unref) saveTimer.unref();
}

function flush() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  save();
}

function get(providerId, channelId) {
  const m = data[key(providerId, channelId)];
  return m ? { owner: m.owner || '', avatar: m.avatar || '' } : null;
}

// 只更新非空字段，空值不会把之前记住的头像/名字擦掉。
function remember(providerId, channelId, { owner, avatar } = {}) {
  const k = key(providerId, channelId);
  const prev = data[k] || { owner: '', avatar: '' };
  const next = { ...prev };
  let changed = false;
  if (owner && owner !== prev.owner) {
    next.owner = owner;
    changed = true;
  }
  if (avatar && avatar !== prev.avatar) {
    next.avatar = avatar;
    changed = true;
  }
  if (!changed) return false;
  next.updatedAt = Date.now();
  data[k] = next;
  scheduleSave();
  return true;
}

module.exports = { FILE, get, remember, flush, key };
