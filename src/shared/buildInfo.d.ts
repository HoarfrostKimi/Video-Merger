/** 构建时由 electron-vite / vitest 通过 define 注入的全局常量 */
interface AppBuildInfo {
  version: string
  commit: string
  branch: string
  builtAt: string
}

declare const __APP_BUILD_INFO__: AppBuildInfo
