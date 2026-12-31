// configUtils.ts - 配置写入校验：键白名单 + 类型校验 + 数值钳制
// IPC config:save 与手机端 POST /api/config 共用。
// HTTP 模式采用严格正向白名单：只放行移动端设置页实际使用的 7 个键，其余一律丢弃。

import { PASSWORD_MASK } from './authUtils'
import { CONFIG_LIMITS } from '../shared/configRules'
import { sanitizeRecorderConfig } from '../shared/recorderConfig'

export interface SanitizeOptions {
  /** true = 来自手机端 HTTP：仅放行 HTTP_ALLOWED_KEYS 中的键 */
  http?: boolean
}

const BOOL_KEYS = new Set([
  'darkMode', 'autoOpenWebsite', 'autoOpenFolder', 'autoCloseBrowser', 'autoCloseApp',
  'runInBackground', 'controlEnabled', 'pluginLinkage',
  'autoCleanEnabled', 'autoMergeEnabled', 'autoMergeUpload', 'autoMergeAfterRecord'
])

const STRING_KEYS = new Set([
  'inputFolder', 'inputFolder2', 'outputFolder',
  'uploadVisibility', 'biliBrowserPath', 'biliProfileDir', 'controlPassword'
])

/** 数值键：[min, max, 是否取整]（与桌面/手机设置页共享 CONFIG_LIMITS） */
const NUMBER_RULES: Record<string, [number, number, boolean]> = {
  concurrency: [CONFIG_LIMITS.concurrency.min, CONFIG_LIMITS.concurrency.max, true],
  maxIntervalHours: [CONFIG_LIMITS.maxIntervalHours.min, CONFIG_LIMITS.maxIntervalHours.max, false],
  controlPort: [CONFIG_LIMITS.controlPort.min, CONFIG_LIMITS.controlPort.max, true],
  autoCleanDays: [CONFIG_LIMITS.autoCleanDays.min, CONFIG_LIMITS.autoCleanDays.max, true],
  biliDebugPort: [CONFIG_LIMITS.biliDebugPort.min, CONFIG_LIMITS.biliDebugPort.max, true]
}

/** 手机端设置页（controlServer getMobileHtml saveSettings）实际发送的 7 个键 */
export const HTTP_ALLOWED_KEYS = new Set([
  'maxIntervalHours', 'concurrency', 'pluginLinkage',
  'autoOpenFolder', 'autoOpenWebsite', 'autoCloseApp', 'runInBackground'
])

function isValidSession(s: unknown): boolean {
  if (!s || typeof s !== 'object') return false
  const o = s as Record<string, unknown>
  return typeof o.date === 'string' && typeof o.title === 'string' &&
    typeof o.startTs === 'number' && Number.isFinite(o.startTs) &&
    typeof o.endTs === 'number' && Number.isFinite(o.endTs) &&
    typeof o.mergedAt === 'number' && Number.isFinite(o.mergedAt)
}

/**
 * 过滤配置补丁：只保留已知键且值合法的部分。
 * - 未知键：丢弃
 * - 类型不对：丢弃该键（不影响其他键）
 * - 数值越界：钳制到边界
 * - controlPassword：脱敏占位符 *** 忽略不覆盖旧值
 * - autoMergeTime：仅接受 HH:mm（24 小时制）
 * - uploadEngine：仅接受 'extension' | 'cdp'
 */
export function sanitizeConfigPatch(input: unknown, opts: SanitizeOptions = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  const src = input as Record<string, unknown>

  for (const [key, value] of Object.entries(src)) {
    if (opts.http && !HTTP_ALLOWED_KEYS.has(key)) continue

    if (BOOL_KEYS.has(key)) {
      if (typeof value === 'boolean') out[key] = value
      continue
    }
    if (STRING_KEYS.has(key)) {
      if (key === 'controlPassword' && value === PASSWORD_MASK) continue
      if (typeof value === 'string') out[key] = value
      continue
    }
    if (key in NUMBER_RULES) {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue
      const [min, max, int] = NUMBER_RULES[key]
      let v = Math.min(max, Math.max(min, value))
      if (int) v = Math.round(v)
      out[key] = v
      continue
    }
    if (key === 'autoMergeTime') {
      if (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)) out[key] = value
      continue
    }
    if (key === 'uploadEngine') {
      if (value === 'extension' || value === 'cdp') out[key] = value
      continue
    }
    if (key === 'inputFolders') {
      if (Array.isArray(value)) {
        out[key] = value
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter(Boolean)
          .slice(0, 16)
      }
      continue
    }
    if (key === 'recorder') {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        out.recorder = sanitizeRecorderConfig(value)
      }
      continue
    }
    if (key === 'hiddenFolderKeys') {
      if (Array.isArray(value) && value.every((k) => typeof k === 'string')) out[key] = value
      continue
    }
    if (key === 'mergedSessions') {
      if (Array.isArray(value) && value.every(isValidSession)) out[key] = value
      continue
    }
    // 未知键：丢弃
  }
  return out
}