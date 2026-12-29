# B站投稿助手（Chrome MV3 扩展）

配合「视频合并工具」使用的浏览器扩展。源码按模块拆分在 `src/content/` 下，用 esbuild 打包成 MV3 要求的单文件 `dist/content.js`（不压缩、UTF-8 直出中文，保证错误报告里的 `fn.toString()` 可读）。

> 本目录**不打进 App 安装包**。用户在浏览器 `chrome://extensions` 以「加载已解压的扩展程序」加载本目录。

## 开发与构建

```bash
# 在仓库根目录执行（推荐，会走根目录测试门禁）：
npm run build:extension     # 构建 src/content/ → dist/content.js
npm run check:extension     # 只检查 dist/content.js 是否与源码一致（不一致退出码 1）
npm test                    # 跑全量 Vitest（含扩展用例）+ dist/content.js 一致性检查

# 或在当前目录执行：
npm run build
npm run watch               # 监听修改自动重建
```

**改完 `src/` 必须重建 `dist/content.js` 并一起去提交**（`dist/content.js` 已被 git 跟踪；根 `.gitignore` 的 `dist/` 规则会让 `git add` 拒绝它，用 `git add -u -- bilibili-extension/dist/content.js`）。

## 改完代码在浏览器生效

到 `chrome://extensions` 对「B站投稿助手」点 **重新加载**，确认注入面板标题显示当前版本标记（如 `B站投稿助手 · v8`）。标题没出现新标记 = 浏览器跑的还是旧代码。

## 源码结构

| 路径 | 职责 |
|---|---|
| `src/content/index.js` | 入口：防重复注入面板；解析并校验 URL `autoFiles` 参数，立即用 `history.replaceState` 清掉 `autoFiles` 防刷新重投；逐文件按需下载→调用 `batchUpload`；仅全部成功才发一次性 `doneToken` 完成信号 |
| `src/content/flow.js` | `uploadAndSubmit` / `batchUpload` 主流程。支持 File 或 `{ name, load }` 惰性下载项；`draftOnly` 草稿模式、公开可见确认、添加视频按钮多文案匹配、防串稿中止（文件已入队后失败不再投下一个）、`stopActiveBatch()` 停止后续任务 |
| `src/content/config.js` | 选择器、按钮文案、超时、存储键集中配置（B站改版优先改这里） |
| `src/content/core/` | 工具层：`find.js`（TreeWalker 定位、排除面板/工具栏 input）、`wait.js`（MutationObserver 等待统一 clearTimeout/disconnect，支持 signal）、`title.js`（与主进程 `parseTitle` 单测对齐）、`storage.js`（`chrome.storage.local` 封装、内存兜底、旧 localStorage 迁移、可见范围白名单）、`download.js`（流式下载与进度日志）、`errorReport.js`（日志缓冲/DOM 截断、错误包脱敏与串行落盘）、`autoFilesGuard.js`、`webcodecsFrame.js`（WebCodecs 截帧）、`mp4.js`（时长/轨道解析） |
| `src/content/steps/` | 分步实现：`upload.js`、`form.js`（标题/声明/可见范围 fail-closed）、`cover.js`（4:3 与 16:9 独立裁图、弹窗内非工具栏 input、可选推荐封面兜底、「未修改→确认同步」处理）、`submit.js`（只认提交正信号、不盲点二次）、`safety.js`（草稿恢复点「不用了」、风控验证码等人工最多 10 分钟） |
| `src/content/ui/panel.js` | 注入面板：可见范围、仅草稿模式、封面兜底开关、日志、停止后续任务、复制错误包、标题栏拖拽与最小化 |

## 安全与隐私规则

- **权限最小化**：`permissions` 只有 `storage`、`clipboardWrite`；`host_permissions` 只有 `http://127.0.0.1/*`（不要加 `localhost` 或 `*://*/*`，不要加回 `activeTab`）。
- **存储隔离**：配置与错误报告存 `chrome.storage.local`（页面脚本读不到）；`localStorage` 旧键启动时一次性迁移并删除。
- **来源白名单**：`autoFiles` 只接受 `http://127.0.0.1:<port>` 且带合法 `fileId`（32 hex）、`token`（48 hex）、`doneToken`（64 hex）的同批次 URL，拒绝任意公网/内网地址。
- **不要绕过失败校验**：可见范围未确认选中、创作声明失败、封面失败（未开启兜底）、投稿无正信号都必须抛错记 `failed`，不能为了「跑完」吞异常。
