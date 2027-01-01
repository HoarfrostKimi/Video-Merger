// postMergePlan.ts - 合并完成后的自动动作统一决策（纯函数；投稿统一走原生 CDP，行为矩阵见 AGENTS.md）
// 抽出来的目的：把「打开目录 × 自动投稿 × 自动关 App」收敛到一处，杜绝组合行为漂移。

export interface PostMergePlanInput {
  /** manual = 桌面手动合并（受 autoOpenWebsite/autoCloseApp 等控制）；autoMerge = 定时自动合并（受 autoMergeUpload 控制） */
  context: 'manual' | 'autoMerge'
  autoOpenFolder?: boolean
  outputFolder?: string
  /** 合并后是否自动投稿（CDP 引擎） */
  autoOpenWebsite?: boolean
  autoCloseApp?: boolean
  autoMergeUpload?: boolean
  /** 本次合并成功组数（0 表示没有任何成功产出，绝不允许自动投稿或自动关 App） */
  successCount?: number
}

export interface PostMergePlan {
  openFolder: boolean
  mode: 'none' | 'cdpUpload'
  closeAppOnDone: boolean
}

export function computePostMergePlan(input: PostMergePlanInput): PostMergePlan {
  const none = (openFolder = false): PostMergePlan => ({ openFolder, mode: 'none', closeAppOnDone: false })

  const successCount = input.successCount === undefined ? 1 : input.successCount
  const wantOpenFolder = Boolean(input.context === 'manual' && input.autoOpenFolder && input.outputFolder)

  // 红线：没有任何成功合并产出时（对齐 Home 的 if (successCount > 0) 外壳），不打开目录、不投稿、不关 App
  if (successCount <= 0) return none(false)

  if (input.context === 'autoMerge') {
    if (!input.autoMergeUpload) return none(false)
    // 定时自动合并只自动投稿，不自动关 App（无人值守后台模式，关掉后后续定时任务也不会跑）
    return { openFolder: false, mode: 'cdpUpload', closeAppOnDone: false }
  }

  // 桌面手动合并：未开启 autoOpenWebsite 时不触发投稿/关 App 动作
  if (!input.autoOpenWebsite) return none(wantOpenFolder)

  // 仅 CDP 投稿成功结果后才由调用方执行 forceQuit；CDP 失败绝不关 App
  return { openFolder: wantOpenFolder, mode: 'cdpUpload', closeAppOnDone: Boolean(input.autoCloseApp) }
}
