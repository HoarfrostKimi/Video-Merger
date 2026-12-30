// inputFolders.ts - 多输入目录配置归一化与兼容（纯函数，主进程与渲染进程共用）
// 新配置写 inputFolders 数组；旧配置只有 inputFolder / inputFolder2 时自动兼容为数组。

export interface InputFoldersConfig {
  inputFolder?: string
  inputFolder2?: string
  inputFolders?: string[]
}

function folderKey(p: string): string {
  return p.trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function normalizeInputFolders(folders: unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of folders) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = folderKey(trimmed)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

export function getInputFolders(cfg: InputFoldersConfig): string[] {
  if (Array.isArray(cfg.inputFolders) && cfg.inputFolders.length > 0) {
    return normalizeInputFolders(cfg.inputFolders)
  }
  return normalizeInputFolders([cfg.inputFolder, cfg.inputFolder2])
}