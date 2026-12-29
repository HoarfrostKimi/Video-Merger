import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

const pkgVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')).version

// 只跑 tests/ 下的测试。
// 不限定 include 时 vitest 会把 .workbuddy/backup/ 里的历史备份（cover.test.js、
// declaration.test.js）也收进来 —— 它们依赖 happy-dom 且是旧版本代码，
// 会让 `npm test` 必挂，掩盖真正要跑的用例。
export default defineConfig({
  define: {
    __APP_BUILD_INFO__: JSON.stringify({
      version: pkgVersion,
      commit: 'vitest',
      branch: 'test',
      builtAt: '2026-01-01T00:00:00.000Z',
    }),
  },
  test: {
    include: ['tests/**/*.test.{ts,tsx}'],
    exclude: ['node_modules/**', 'out/**', 'dist/**', '.workbuddy/**'],
  },
})
