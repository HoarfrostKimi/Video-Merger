// mergeState.ts - 合并互斥锁：桌面端 IPC、手机端 HTTP、定时自动合并共用同一把锁，
// 防止多条入口同时合并（独立成模块，供 index / autoMerge 共享，避免回调绕圈）

let isMerging = false

export function getIsMerging(): boolean {
  return isMerging
}

export function setIsMerging(value: boolean): void {
  isMerging = value
}