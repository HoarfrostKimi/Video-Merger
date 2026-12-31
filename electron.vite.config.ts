import { resolve } from 'path'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

/** 读取版本号 + git commit 短哈希 + 构建时间，注入 main/preload/renderer 全局常量，方便实机排障识别具体代码版本 */
function readBuildInfo(): { version: string; commit: string; branch: string; builtAt: string } {
  const rootDir = __dirname
  const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf-8'))
  const git = (args: string[]): string => {
    try {
      return execFileSync('git', args, { cwd: rootDir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return ''
    }
  }
  const commit = git(['rev-parse', '--short=8', 'HEAD']) || process.env.GITHUB_SHA?.slice(0, 8) || 'unknown'
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']) || (process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || 'unknown')
  return { version: String(pkg.version || '0.0.0'), commit, branch, builtAt: new Date().toISOString() }
}

const defineBuildInfo = { __APP_BUILD_INFO__: JSON.stringify(readBuildInfo()) }

export default defineConfig({
  main: {
    define: defineBuildInfo,
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    define: defineBuildInfo,
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    define: defineBuildInfo,
    resolve: {
      alias: {
        '@': resolve('src/renderer/src')
      }
    },
    plugins: [
      react(),
      {
        // 只在生产构建注入严格 CSP：开发态保留 Vite HMR ws 与 React Refresh 内联引导脚本，避免 dev 白屏
        name: 'video-merger-csp',
        apply: 'build',
        transformIndexHtml(html: string) {
          const csp = [
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob: https: http://127.0.0.1:*",
            "font-src 'self' data:",
            "media-src 'self' blob: http://127.0.0.1:*",
            "connect-src 'self' http://127.0.0.1:*",
            "worker-src 'self' blob:",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'self'"
          ].join('; ')
          const tag = `    <meta http-equiv="Content-Security-Policy" content="${csp}" />\n`
          return html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n${tag.trimEnd()}`)
        }
      }
    ]
  }
})
