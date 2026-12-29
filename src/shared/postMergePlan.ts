// postMergePlan.ts - 合并完成后的自动动作统一决策（纯函数；行为矩阵见 AGENTS.md，单测覆盖全组合）
// 抽出来的目的：把「投稿引擎 × 插件联动 × 自动打开投稿页 × 自动关浏览器(实际最小化) × 自动关 App」
// 收敛到一处，杜绝改了一个开关导致组合行为漂移（尤其“不该关的关了/该等的没等”）。

export type UploadEngineKind = 'cdp' | 'extension'

export interface PostMergePlanInput {
  /** manual = 桌面手动合并（受 autoOpenWebsite/pluginLinkage 等控制）；autoMerge = 定时自动合并（受 autoMergeUpload 控制） */
  context: 'manual' | 'autoMerge'
  uploadEngine: UploadEngineKind
  autoOpenFolder?: boolean
  outputFolder?: string
  autoOpenWebsite?: boolean
  pluginLinkage?: boolean
  autoCloseBrowser?: boolean
  autoCloseApp?: boolean
  autoMergeUpload?: boolean
  /** 本次合并成功组数（0 表示没有任何成功产出，绝不允许自动投稿或自动关 App） */
  successCount?: number
}

export interface PostMergePlan {
  openFolder: boolean
  mode: 'none' | 'cdpUpload' | 'extensionAutoUpload' | 'extensionOpenPage'
  openWebsite: boolean
  passFilesToExtension: boolean
  minimizeBrowser: boolean
  pollPluginDone: boolean
  closeAppOnDone: boolean
}

export function computePostMergePlan(input: PostMergePlanInput): PostMergePlan {
  const none = (openFolder = false): PostMergePlan => ({
    openFolder,
    mode: 'none',
    openWebsite: false,
    passFilesToExtension: false,
    minimizeBrowser: false,
    pollPluginDone: false,
    closeAppOnDone: false,
  })

  const successCount = input.successCount === undefined ? 1 : input.successCount
  const wantOpenFolder = Boolean(input.context === 'manual' && input.autoOpenFolder && input.outputFolder)

  // 红线：没有任何成功合并产出时（对齐 Home 的 if (successCount > 0) 外壳），不打开目录、不投稿、不关 App
  if (successCount <= 0) return none(false)

  if (input.context === 'autoMerge') {
    if (!input.autoMergeUpload) return none(false)
    return {
      ...none(false),
      mode: input.uploadEngine === 'cdp' ? 'cdpUpload' : 'extensionAutoUpload',
      passFilesToExtension: input.uploadEngine === 'extension',
      // 定时自动合并只自动投稿，不自动关 App（无人值守后台模式，关掉后后续定时任务也不会跑）
      closeAppOnDone: false,
    }
  }

  // 桌面手动合并：未开启 autoOpenWebsite 时不触发任何投稿/打开网页动作
  if (!input.autoOpenWebsite) return none(wantOpenFolder)

  if (input.uploadEngine === 'cdp') {
    return {
      openFolder: wantOpenFolder,
      mode: 'cdpUpload',
      openWebsite: false, // CDP 内部自行打开接管页，外层不要再 openExternal 重复开页
      passFilesToExtension: false,
      minimizeBrowser: false,
      pollPluginDone: false,
      closeAppOnDone: Boolean(input.autoCloseApp), // 由调用方保证只在 CDP 投稿成功结果后才执行
    }
  }

  // extension 引擎：openExternal 打开投稿页；插件联动开启时才传 autoFiles、最小化浏览器、轮询完成信号
  const linkage = Boolean(input.pluginLinkage)
  return {
    openFolder: wantOpenFolder,
    mode: linkage ? 'extensionAutoUpload' : 'extensionOpenPage',
    openWebsite: true,
    passFilesToExtension: linkage,
    minimizeBrowser: linkage && Boolean(input.autoCloseBrowser),
    pollPluginDone: linkage,
    closeAppOnDone: linkage && Boolean(input.autoCloseApp),
  }
}
