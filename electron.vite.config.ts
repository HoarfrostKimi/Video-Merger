import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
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
            "img-src 'self' data: blob:",
            "font-src 'self' data:",
            "connect-src 'self'",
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
