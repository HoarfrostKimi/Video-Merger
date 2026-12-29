// pageAgent.ts - 页面探针注入源码入口（实现见同目录 pageAgentSource.js，经 Vite ?raw 原样内联）
import source from './pageAgentSource.js?raw'

export const PAGE_AGENT_SOURCE: string = source
export const AGENT_GLOBAL = '__biliAgent'
