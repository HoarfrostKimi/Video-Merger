// eslint.config.mjs - 轻量静态检查：TS 推荐规则、禁止显式 any、React Hooks 规则（rules-of-hooks 报错 / exhaustive-deps 提醒）
// 仅覆盖 src 与 tests 的 TS/TSX；脚本产物（out、dist、bilibili-extension/dist）与录播子进程（recording-console）不纳入。
import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'

export default tseslint.config(
  {
    ignores: [
      'out/**',
      'dist/**',
      'node_modules/**',
      'user-data/**',
      'bilibili-extension/**',
      'recording-console/**',
      'scripts/**',
      '**/*.config.*',
      'src/main/biliUploader/pageAgentSource.js',
      'src/main/mobilePanel.client.js',
    ],
  },
  {
    files: ['src/**/*.{ts,tsx}', 'tests/**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    rules: {
      'no-undef': 'off',
      // tsconfig target 为 ES2020，Error options.cause 类型不可用，保留原有 throw new Error(msg) 写法
      'preserve-caught-error': 'off',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
    },
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}', 'tests/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: ['tests/**/*.{ts,tsx}'],
    rules: {
      // 测试桩代码常见写法：mock 用的 Function 类型、this 别名、ts-expect-error 注释等不作为门禁
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unsafe-function-type': 'off',
      '@typescript-eslint/no-this-alias': 'off',
      '@typescript-eslint/ban-ts-comment': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
      'no-useless-escape': 'off',
    },
  },
)
