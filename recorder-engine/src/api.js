// api.js - 供测试/嵌入使用的导出入口（由 esbuild 打成 recorder-engine/dist/engine-api.cjs）
export { createEngine } from './engine.js';
export { createEngineServer } from './server.js';
export { normalizeRecorderConfig, resolveRecorderConfigFromApp } from './config.js';
export { resolveRoomConfig } from './resolve.js';
export {
  sanitizeFileNamePart,
  genSessionBaseName,
  localDateStr,
  groupCompletedSessions,
  mergeSessionFiles,
  isAppHeartbeatFresh,
  readAppHeartbeat,
  HEARTBEAT_FRESH_MS,
  DEFAULT_MERGE_DELAY_MS,
  DEFAULT_WINDOW_MS
} from './autoMerge.js';
export { createDownloader, genRecordUUID, utils as managerUtils } from '@bililive-tools/manager';
