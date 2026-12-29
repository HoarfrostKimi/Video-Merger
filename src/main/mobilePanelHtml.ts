// mobilePanelHtml.ts - 手机控制面板页面组装（HTML 骨架与客户端脚本拆为独立文件维护，构建期 ?raw 内联，避免巨型模板字符串转义陷阱）
import htmlTemplate from './mobilePanel.html?raw'
import clientScript from './mobilePanel.client.js?raw'
import { CONFIG_LIMITS } from '../shared/configRules'

let mobileHtmlCache = ''

/** 返回完整手机端单页 HTML（数值范围与共享 CONFIG_LIMITS 保持一致） */
export function getMobileHtml(): string {
  if (mobileHtmlCache) return mobileHtmlCache
  mobileHtmlCache = htmlTemplate
    .split('__MOBILE_PANEL_SCRIPT__').join(clientScript)
    .split('__CFG_INTERVAL_MIN__').join(String(CONFIG_LIMITS.maxIntervalHours.min))
    .split('__CFG_INTERVAL_MAX__').join(String(CONFIG_LIMITS.maxIntervalHours.max))
    .split('__CFG_CONC_MIN__').join(String(CONFIG_LIMITS.concurrency.min))
    .split('__CFG_CONC_MAX__').join(String(CONFIG_LIMITS.concurrency.max))
  return mobileHtmlCache
}
