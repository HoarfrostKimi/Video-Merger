# AGENTS.md — 给 AI 与维护者的项目指南

本文档是本仓库**维护规则的权威说明**（与代码同步维护）。改代码前先看这里的「质量门禁」「本机环境坑」和「安全红线」。

> **每次改代码必须同步维护文档（硬规则，防“文档过时误导后人”）：**
> 1. **必须**在根目录 `CHANGELOG.md` 的 `## [Unreleased]` 下补 1–3 行本次改动记录——用 `npm run change -- 修复 "说明"` 自动写入（不要手改格式）。`npm test` 会跑纯本地的 `npm run check:docs` 校验 CHANGELOG 结构、代码地图新鲜度与配置版本同步（项目已不设云端 CI，质量把关全靠本地门禁 + 自觉同提交更新日志）。发版用 `npm run release` 自动归档 `[Unreleased]`（默认只本地提交与打 tag），不手写版本小节。
>
> **⚠️ 调试优先规则（用户明确要求）**：每次改完默认只做本地自检并给 debug 运行方式（`npm run dev`，使用项目内 `user-data/`），**不要主动打包安装包、不要跑 `check:all --pack` / `build-dist.mjs` / `update:local` / `release`**；只有用户明确说可以打包或升级安装版时才执行。
>
> **⚠️ 纯本地优先铁律（用户明确要求，最高优先级之一）**：**所有修改、测试、打包、发版都只在本地完成。默认绝不执行 `git push`、绝不推送 tag、绝不上传 GitHub Release 或任何远端产物，也不跑任何依赖远端上传/云端 CI 的检查。** 只有用户在对话里**明确说出「推 GitHub / 推送到远端 / push」**时才允许执行那一次 `git push`。本地提交可以放心累积在本地分支，不需要同步远端。
> 2. 改了目录结构、命令、配置版本号（`CURRENT_CONFIG_VERSION`）、行为开关组合时，**同一个提交里**更新本文件的对应段落。改完任何文件的首行注释或导出后顺手跑 `npm run map` 刷新 `CODEMAP.md`。改完文档 ≠ 额外开新任务，它是本次代码提交的一部分。

## 0. AI 全程自助工作流（不需要人手工操作）

本仓库已为 AI 自助查看、修改、自检、打包、发布设计好闭环。接手任务时按下面流程执行：

1. **快速定位（先读表再读文件）**：先读本文件与 `docs/AI-ONBOARDING.md`（里面有核心数据流图、「想改什么去哪改+跑哪组测试」速查表，表中路径由 `check:docs` 自动保证有效），再用自动生成的 `CODEMAP.md` 按符号/职责定位具体文件。
2. **写代码 + 记日志**：实现功能；每完成一个主题用 `npm run change -- 修复 "具体变化"`（可选分类：安全 / 修复 / 功能 / 工程）写入更新日志；改了导出或首行职责跑 `npm run map`。
3. **一条命令全自检**：`npm run check:all`（跑完文档/CODEMAP、架构依赖边界、ESLint、双 strict tsc、全量 Vitest、内置录播控制台与录制引擎回归、生产构建 9 道门禁，失败项自动抽取关键错误行并落完整日志到 `node_modules/.cache/ai-check/`）。
   - 需要机器可读结果：`npm run check:all -- --json`（输出纯 JSON）。
   - 需要连安装包一起验证：`npm run check:all -- --pack`（追加打 NSIS 包 + `verify:pack`）。
4. **按主题提交**：`git commit` 正常走钩子（**绝不 `--no-verify`**，一个 commit 只装相关变更并包含对应 `CHANGELOG.md` / `CODEMAP.md`）。
5. **不需要人操作的下游动作**：
   - 本地静默升级安装版并重启：`npm run update:local`（注意会关闭正在运行的 `video-merger.exe`，用户明确要求升级时执行）。
   - 纯本地发新版本（递增版本 + 门禁 + 白名单包校验 + CHANGELOG 归档 + 本地 commit 与本地 tag）：`npm run release`（默认**不推送**；仅当用户明确要求上传时才加 `-- --push`）。
6. **给外部任意 AI 发交接包（当前环境看不到文件时）**：运行 `npm run ai:context -- --out <输出文件路径>`（例如输出到桌面 `.md` 文件），它会把 `AGENTS.md`、`docs/AI-ONBOARDING.md`、`CODEMAP.md`、Git 状态和**核心模块全文**打成一个自包含文件（默认 full 模式；`--lite` 为速览节选模式；可在末尾追加指定白名单内文件全文）。直接把这一个文件发给任何 AI 即可让它快速了解整个项目并修改核心代码。
7. **让支持 MCP 的 AI 直接“接实时手柄”（比静态交接包更进一步）**：
   仓库根目录自带 `.mcp.json`（服务器入口 `scripts/mcp-server.mjs`，`npm run mcp:server` 启动，零新增运行时依赖）。支持 MCP 的客户端（Claude Code / Cursor 等）打开本仓库可自动识别；其他客户端手动添加 MCP 配置（把 `<项目绝对路径>` 换成绝对路径，避免客户端 cwd 不同找不到脚本）：
   ```json
   { "mcpServers": { "video-merger-maintainer": { "command": "node", "args": ["<项目绝对路径>/scripts/mcp-server.mjs"] } } }
   ```
   提供 5 个工具（**全部只读或仅跑单测，绝不点 B站 按钮、不修改 B站 页面、不发稿**）：
   - `query_codemap`：按关键词查代码地图定位文件与导出函数；
   - `run_targeted_tests`：只跑 `tests/` 下指定的 `.test.ts/.test.tsx` 文件并返回结果（参数严格限制在 `tests/` 目录内）；
   - `read_project_docs`：按枚举读指定权威文档（`agents` / `onboarding` / `codemap` / `changelog` / `readme`）；
   - `read_cdp_logs`：读本机 `bili-cdp.log` 尾部与失败截图列表，`withLatestImage=true` 直接回传最新失败截图供视觉分析；
   - `inspect_bili_page_dom`：只读连接 `127.0.0.1:<调试端口>`（默认 9333）Chrome，执行**只读** `Runtime.evaluate` 抓取真实页面 DOM 结构与文本片段（B站 改版时 AI 自己看现场，不用人工截 DOM）。

本仓库对多种 AI 客户端的入口做了统一：`CLAUDE.md`、`GEMINI.md`、`.cursorrules`、`.github/copilot-instructions.md` 都只是指向本文件的指针（由 `check:docs` 保证不漂移）。

## 0.1 日常报错 / 卡死自愈（首页健康通知 → 交给 AI）

应用内置了每日故障报告与健康监测，**用户不需要手工翻日志**：

- **首页健康通知**：当天出现报错、窗口无响应、主/渲染线程卡顿、进程崩溃、上次异常退出时，首页顶部会自动出现琥珀色通知卡，显示异常数量与最近一次摘要。
  - 「复制报告给 AI」：把当天 Markdown 报告（已脱敏）复制到剪贴板，用户直接粘贴给任意 AI 即可开始排障；
  - 「导出」：选择位置保存当天报告 `.md`；
  - 点关闭后，有新异常（latestAt 更新）会再次提醒。
- **报告落盘位置**（按用户本地日期切分，只保留最近 14 天）：
  - 开发版（`userData` 在项目内）：`user-data/diagnostics/daily/YYYY-MM-DD.md`
  - 安装版：`%APPDATA%\video-merger\diagnostics\daily\YYYY-MM-DD.md`
  - 原始事件 JSONL：同目录上级 `diagnostics/history/YYYY-MM-DD.jsonl`（供精确复现/统计）
  - 运行心跳：`diagnostics/runtime.json`；正常退出由 `before-quit` 写入 `clean:true`。安装版下次启动若上次只留下 `running:true` 心跳，会自动补记一条 `unclean-exit` 异常退出事件（开发模式关闭此推断，避免热重启误报）。
  - 一键打印最近报告给终端里的 AI：`npm run maintenance:report`（也可加日期参数 `-- 2026-12-30`）。
  - 主进程运行日志（正常路径也能回溯，不只是异常）：`userData/logs/app-YYYY-MM-DD.log`（安装版 `%APPDATA%\video-merger\logs\`，开发版 `user-data/logs/`）；按天 + 单文件 5MB 轮转（`.1/.2`），保留 7 天，写入前经 `redactDiagnosticText` 脱敏；`npm run logs:app` 看尾部（可加日期与行数 `-- 2026-12-31 200`）。实现入口 `src/main/appLogger.ts`（`index.ts` 启动时 `installMainLogger` + `installConsoleBridge`、`before-quit` 调用 `flushAppLogs`、录播子进程输出经 `appendAppLog` 写入；`tests/appLogger.test.ts` 覆盖）。
- **实现入口**（改这块先读这三处）：
  - `src/main/diagnosticsStore.ts`：每日报告生成、脱敏（`redactDiagnosticText`）、事件上限/截断、异常退出检测（纯 Node，已由 `tests/diagnosticsStore.test.ts` 覆盖）；
  - `src/main/ipc/diagnosticsIpc.ts`：IPC `diagnostics:*`（渲染层上报、首页摘要、复制/导出报告）；
  - `src/main/index.ts`：`process` 未捕获异常、`BrowserWindow` 的 `unresponsive/responsive`、`render-process-gone`、`did-fail-load`、主进程事件循环看门狗（阻塞 ≥3 秒且 60 秒冷却）与 30 秒心跳；`src/renderer/src/App.tsx` 上报渲染层 `error/unhandledrejection` 与渲染线程卡顿（≥2.5 秒且 60 秒冷却）；`src/renderer/src/components/HealthBanner.tsx` 是首页通知卡。
- **AI 收到故障报告后的标准维护流程**：
  1. 先读报告顶部「构建与环境」和「事件明细」，确认 commit 是否对应当前仓库；优先处理 `hang / jank / crash / unclean-exit` 与重复出现的 `error`。
  2. 本仓库内直接读 `user-data/diagnostics/daily/<日期>.md`（或让用户粘贴报告/运行 `npm run maintenance:report`），用 `CODEMAP.md` 定位相关文件；先复现或补测试（`tests/diagnosticsStore.test.ts` 是这块的回归测试）。
  3. 做最小必要修复；不要为了日志报警去改业务行为或删掉告警。若新增诊断类型，同步更新 `DiagnosticKind` 注释/标签与测试。
  4. 按硬规则跑 `npm run change -- 修复 "..."`（或功能）、需要时 `npm run map`，然后 `npm run check:all` 全通过，再本地 `git commit`（**绝不 push**）。
  5. 报告保持脱敏，不把用户密码/token/cookie 写进报告或贴到公开渠道；不要把诊断报告目录（`user-data/diagnostics/`）提交进 git。

## 1. 项目是什么

Electron 33 + React 18 + TypeScript 5（`strict: true`）+ Ant Design 5 桌面应用：
把录播姬等工具产出的 FLV 分段按场次扫描分组，用 FFmpeg `stream copy` 合并成 MP4，并支持定时自动合并、手机局域网控制面板（默认端口 9820）、B 站自动投稿（原生 CDP 接管浏览器），以及内置「录播」页（直播录制控制、监控室、录像回放、快捷添加直播间）。

录播页是 App 内的原生 React 工作区（`src/renderer/src/components/RecordingConsoleView.tsx` + `src/renderer/src/components/recording/*`：房间管理 / 录像回放 / 录播设置），「监控室」是独立原生窗口（`src/renderer/src/components/MonitorWallWindow.tsx`，2/3/4 网格 + 每房间跨度）；主进程托管的 `recording-console/` 子进程只提供 `/api` 与 `/media`（只监听 `127.0.0.1` 随机端口），**不再有 `public/` 前端、iframe 或 `?embed=1`**。真实录制引擎是内置的无头录制服务 `recorder-engine/`（独立常驻 Node 进程，只读 `config.json` 的 `recorder` 块，房间/状态/历史在 `userData/recorder/`）：视频合并 App 退出不结束它，已开始的录制继续；完全内置，不依赖任何外部录播软件。

## 2. 目录结构与职责地图

```text
src/
├── main/                        # 主进程
│   ├── index.ts                 # 入口：单实例锁、窗口/托盘、IPC 注册、自动清理/自动合并调度
│   ├── config.ts                # config.json 读写、原子写入、损坏备份保护、目录级 watch
│   ├── configUtils.ts           # 配置脱敏（密码 ***）、HTTP 允许修改的 7 键白名单、数值范围清洗
│   ├── authUtils.ts             # scrypt 密码哈希、timingSafeEqual、内存 SessionStore、Cookie 解析
│   ├── scan.ts / scanUtils.ts   # 双目录扫描合并、文件名解析、分组/录制中过滤、完整合并判定
│   ├── ffmpeg.ts                # FFmpeg 合并/转码、进度行缓冲、磁盘预留、原子替换回滚、任务取消；路径优先 VM_FFMPEG_PATH → resources/bin/ffmpeg.exe → @ffmpeg-installer
│   ├── cleanup.ts               # 自动清理（仅显式开启才执行，移回收站，TOCTOU 复查）
│   ├── appLogger.ts             # 主进程运行日志：console 镜像落盘到 userData/logs、脱敏、按天/大小轮转、保留 7 天
│   ├── mergedFiles.ts           # 已合并文件扫描与缓存（支持递归）
│   ├── mergeState.ts            # 合并中锁与状态
│   ├── controlServer.ts         # 手机控制面板 HTTP（内嵌移动端 HTML/JS）、会话鉴权、视频流鉴权
│   ├── pathUtils.ts / httpUtils.ts # 路径越界/文件名/HTTP 协议校验纯函数
│   └── biliUploader/            # CDP 投稿引擎（主进程直连 Chrome/Edge CDP）
│       ├── index.ts             # 投稿入口编排、登录等待、完成回调、日志落盘
│       ├── browser.ts           # 浏览器探测/启动/接管、开新页与旧页按状态回收、启动参数校验
│       ├── browserState.ts      # 仅对自有 bili-profile 的 Local State 原子开启 background_mode
│       ├── cdp.ts               # WebSocket CDP 连接、回环 URL 白名单、超时 terminate
│       ├── driver.ts            # 隔离世界探针注入、真 file chooser 视频注入、封面双比例槽位
│       ├── uploader.ts          # BiliUploader 批量/单视频步骤、终检、提交正信号（标题解析/超时常量从 title.ts 重导出）
│       ├── title.ts             # parseTitle/cleanTitle/limitBiliTitle 与 TIMEOUTS（纯函数，无 DOM/Electron 依赖）
│       ├── pageAgent.ts         # 通过 ?raw 原样导入探针字符串
│       ├── pageAgentSource.js   # 页面内同步探针（必须纯同步：禁止 setTimeout/Promise/await）
│       └── frame.ts             # FFmpeg 截帧（4:3 / 16:9）
├── preload/index.ts             # contextBridge 仅暴露受控 window.api（无 electronAPI，不透传事件对象）
├── shared/                      # 主进程与渲染进程共享纯逻辑（配置范围 configRules、命名 naming、筛选 groupFilter）
└── renderer/src/                # React UI（pages/Home.tsx + hooks/ useAppConfig/useScanWorkspace/useUploadFlow/useMergeController；pages/SettingsDrawer.tsx；components/ 含 RecordingConsoleView、MonitorWallWindow 与 recording/* 原生录播面板；assets/styles/global.css 为仅含 @import 的样式入口，分节样式在 assets/styles/global/01~09-*.css，顺序即层叠顺序）

tests/                           # Vitest 测试（直接测真实模块与实例行为）
recording-console/               # 内置录播监控服务（零 npm 依赖，由主进程用独立 Node 子进程托管，只提供 /api 与 /media）
├── server.js                    # 录播 HTTP 服务：房间控制、录像库、HLS/转封装（前端已迁到 App 内原生 React，无 public/）
├── src/                         # engineClient.js(内置录制引擎 HTTP 客户端)、library.js(扫描归并)、media.js(转封装/HLS)、config.js、roomMeta.js 等
└── test/                        # node:test 回归测试（npm run test:recording）
recorder-engine/                 # 内置无头录制引擎（上游录制后端源码整包内嵌，无 Electron/无界面；仅自用）
├── src/                         # config/resolve/engine/server/history/store/index（调度/配置/历史/HTTP，esbuild 打包源码）
├── vendor/recorder-core/        # 内嵌的完整录制后端源码（liveManager、StreamGet、全部平台 Recorder 与弹幕监听包；来源/许可/补丁见其中 PATCHES.md）
├── build/recorder-engine.cjs    # 打包产物（提交入库；npm run build:engine 重建；支持 ffmpeg / bililive / mesio 三种下载器）
└── test/                        # node:test 回归测试（npm run test:engine）
resources/bin/                   # 录音专用引擎二进制（随 App 打包、asarUnpack）：BililiveRecorder.Cli.exe、mesio.exe
electron-builder.yml             # 唯一的 electron-builder 配置（NSIS 打包；旧的 .pack.yml 已删除）
build.bat / build.sh             # 一键打包脚本（动态读 package.json version；build.bat 为 UTF-8 BOM）
```

**历史遗留说明**：`scripts/` 下曾经的 32 个 `probe-*.ts` / `verify-*.ts` 是 2026-12-05 对真实浏览器的一次性 CDP 调试脚本（部分会直接操作真实投稿页），已于本次整理删除（可在 git 历史中查），日常验证一律走 `tests/` 下的 Vitest 用例。`产品需求文档.md` / `功能规格文档.md` / `deliverables/` / `docs/backend-review` 等过时文档也已清理，不要再把旧规格当依据，**以代码与本文档为准**。

## 3. 质量门禁与常用命令

```bash
npm run dev            # debug 开发模式（先重建录制引擎再 electron-vite dev，HMR；调试默认用它，不打包）
npm test               # = npm run test:unit + test:recording + test:engine + check:docs 文档/CHANGELOG 检查 + check:boundaries
npm run check:docs     # 纯本地文档一致性检查（CHANGELOG + CODEMAP 新鲜度 + AI 入口指针 + 路径有效性，不碰 git 远端）
npm run check:boundaries # 架构依赖方向门禁（已串进 npm test 与 check:all，防跨层乱引用）
npm run check:all      # AI 一站式 9 道本地门禁自检（--json 输出 JSON；--pack 加本地打包与 verify:pack）
npm run lint           # ESLint 静态检查（src + tests；含 @typescript-eslint 推荐规则、禁显式 any、react-hooks 规则）
npm run lint:fix       # ESLint 自动修复可修项
npm run format         # Prettier 格式化指定文件：npm run format -- <文件...>（未全仓强制，避免无关大 diff）
npm run change         # 给 CHANGELOG [Unreleased] 写日志：npm run change -- 修复 "说明"
npm run map            # 重新生成 CODEMAP.md 代码地图（check:docs 会校验它与源码同步）
npm run logs:app       # 打印主进程运行日志尾部（userData/logs；可加日期与行数，如 -- 2026-12-31 200）
npm run ai:context     # 给外部任意 AI 生成自包含交接包（默认核心全文，--lite 速览，--out 指定输出路径）
npm run mcp:server     # 启动本项目的 MCP 维护服务器（stdio，供 AI 客户端接入只读探针/定向测试等工具）
npm run test:unit      # 只跑 Vitest（vitest run）
npm run test:recording # 只跑内置录播控制台 node:test 回归测试
npm run test:engine    # 只跑内置录制引擎 node:test 回归测试（合成测试流，不访问外网）
npm run build:engine   # 重建内置录制引擎单文件产物 recorder-engine/build/*.cjs（dev 启动前也会自动执行）
npm run typecheck      # 两套 strict tsc --noEmit（tsconfig.node.json + tsconfig.web.json）
npm run build          # electron-vite build（产物 out/main、out/preload、out/renderer）
npm run dist           # 纯本地打 NSIS 安装包 dist/video-merger-<version>-setup.exe（scripts/build-dist.mjs，publish 已禁用，绝不上传）
npm run verify:pack    # 校验已打好的安装包：白名单无杂质、真实外部 require 依赖与 unpacked 资源齐全、commit 已注入
npm run update:local   # 本地一键构建打包 → 关闭运行中的旧 App → 静默安装(/S) → 重启新版（支持 -- --dry-run 预览）
npm run release        # 纯本地发版：干净 master 检查 → 门禁与白名单包校验 → 递增版本 → 本地 commit+tag（默认不 push；显式 -- --push 才上传，支持 -- --dry-run）
```

提交前必须全部通过：`npm test`、`npm run typecheck`、`npm run build`。

### 测试写作原则（重要）
- **直接测真实导出的模块、实例方法或真实加载的 preload/探针代码**，禁止写「自己抄一遍函数再测自己」或「`readFileSync` 源码后断言包含某句代码/顺序」的字符串假门禁。
- **探针 / 页面选择器测试优先用真实 DOM 快照回放**：样本放在 `tests/fixtures/dom/*.html`（必须是**脱敏真实 B站 DOM**——去掉个人标题、blob URL 与内部追踪属性，用 `data-rect="x,y,w,h"` 标注测试坐标），用 `jsdom` 标准 DOM 跑 `PAGE_AGENT_SOURCE`（见 `tests/domSnapshotReplay.test.ts`）。不要只靠手写的 `El` 假桩“自证出图”。B站 改版后把出错现场的脱敏 outerHTML 存成新快照加用例。
- **版本与发布**：`package.json` version 不要长期停在同一个号。本地构建通过 `electron.vite.config.ts` 注入 `__APP_BUILD_INFO__`（version/commit/branch/builtAt），日志第一行与设置页底部均可见。发新版走 `npm run release`。
- 少数例外属于架构硬约束断言（例如 `pageAgentSource.js` 必须不含 `setTimeout`/`await`/`new Promise`，`electron-builder.yml` 必须排除 `*.pem`），改这些约束本身时才同步改测试。

## 4. 本机（用户 Windows 环境）已验证的坑

1. **盘符大小写导致 Vitest 报 `reading 'config'`（已通过代码级根治）**：
   工具 Bash 的 cwd 常是小写 `d:\qoder\视频合并app`，直接 `node node_modules/vitest/vitest.mjs` 会把 runner chunk 挂在 `file:///d:/` 下，与 realpath `D:` 下的测试 runner 形成两份实例。
   **现状**：`npm test` / `npm run test:unit` 已改走 `scripts/run-vitest.mjs`（用 realpath 路径启动 Vitest）并设 `root: realpath`——**任何 cwd 盘符大小写下直接跑 `npm test` 或 `npm run check:all` 即可**。只有自己手写脚本直接调 `vitest.mjs` 时才需走 `scripts/run-vitest.mjs`（同样用真实大写盘 cwd）。
2. **不要用 `npm test | tail` 判断通过**：管道会把非零退出码变成 `tail` 的 0。用 `spawnSync` 检查 `r.status`。
3. **本机工具环境限制**：
   - `wmic` 被策略禁用；从 Bash 调 `powershell` 会被拦截。查进程/端口用 `netstat -ano` + `tasklist /FO CSV /NH`，或用 PowerShell 工具（优先语法兼容 5.1，需要 7 语法时调 `& pwsh`）。
   - PowerShell 工具禁止 `Add-Type` / `Reflection.Assembly.Load` / `New-Object -ComObject`；它的 `Remove-Item` 已被 WorkBuddy 包装成安全删除（进回收站）。
   - Bash 沙箱跨目录写工作区外部可能 `EPERM`；PowerShell 工具的 `Move-Item` 可以移到 `D:\qoder\_vm_cleanup_backup_20261229\` 这类外部备份目录。
   - 不要从工具里代启动 WebView2/Tauri GUI 程序（会白屏/丢托盘）。
4. **打包已彻底禁用联网上传（保持现状，勿改回）**：
   `electron-builder.yml` 已设 `publish: null`，且 `npm run dist` 走 `scripts/build-dist.mjs`（直接用 node 跑本地 electron-vite / electron-builder CLI，自动清除环境变量 `CI` 并设 `CSC_IDENTITY_AUTO_DISCOVERY=false`）。即使外部环境设了 `CI=true`，本地打包也不会去发布 GitHub Release 或索要 `GH_TOKEN`，也不会因无证书签名失败。
5. **tsc 编译输出目录**：
   `tsconfig.node.json` 与 `tsconfig.web.json` 的 `outDir` 都指向 `node_modules/.cache/ts-build/...`（否则 `composite: true` 下跑 `tsc -b` 会把 `.js`/`.d.ts` 写进 `out/` 或源码旁边），不要让 `tsc -b` 污染 `out/`（`out/` 只由 electron-vite 生成 main/preload/renderer）。

## 5. 安全与业务红线（改动时绝不可破坏）

- **架构依赖边界（由 `npm run check:boundaries` 自动强制，违规即红）**：
  - `src/shared/**` 只能放纯函数/纯常量，**禁止 import `electron`、`node:*` 或任何 Node 内置模块**（渲染层也会加载）；
  - `src/renderer/**` **禁止相对路径引用 `src/main` 或 `src/preload`**（跨进程只走 `window.api` IPC，共享类型放 `src/shared`）；
  - `src/main/mobilePanel.client.js` 是浏览器脚本，同样别引 Node 模块。
- **Preload / IPC**：只暴露 `window.api`；危险 IPC 必须校验路径白名单、文件后缀、http(s) 协议；不向渲染层透传 `IpcRendererEvent`。
- **手机控制服务（controlServer.ts）**：
  - 密码只存 scrypt 哈希（`config:load` 对外只回 `'***'`）；鉴权用内存随机 Session（Cookie HttpOnly 或 X-Token），重启后需重登。
  - HTTP 修改配置只放行 `HTTP_ALLOWED_KEYS` 那 6 个键；不返回 `Access-Control-Allow-Origin: *`；合并输出文件名由服务端统一生成，禁止客户端传任意路径。
- **投稿引擎（唯一走原生 CDP）**：不再有浏览器扩展、本地文件服务或 `autoFiles` URL；投稿由主进程直连浏览器完成。
- **可见范围与投稿确认（隐私红线）**：
  - 未明确选中目标可见范围就中止，绝不按页面默认（可能公开）投出去。
  - 点击「立即投稿」后只认 `waitAuto`/`submitting`/`submitLanded`/成功文本等正信号，未拿到正信号**绝不盲点第二次**；出现二次确认弹窗交人工。
  - 卡片只做数量断言，程序绝不替用户删除卡片；文件已进入页面队列后失败则中止后续任务防串稿。
- **CDP 投稿流程（用户明确锁定的旧版行为，已多次推翻改动，勿再改）**（详见 `src/main/biliUploader/uploader.ts`、`index.ts`、`browser.ts`，恢复提交 `2818f6c` / `3bd3a11`）：
  - **填完即投、不等上传**：标题 / 创作声明 / 可见范围 / 封面 / 终检完成后立刻点「立即投稿」，拿到 `waitAuto` / `submitting` 即视为受理并返回；**严禁改回“先等上传完成再点投稿”**（用户会直接看到“没点投稿”）。
  - **多视频同一页面顺序投，绝不新开标签页**：第 1 个走主上传区 `.bcc-upload-wrapper input`；第 2 个起在当前页点「添加视频」`setFileViaAddVideo`（真 file chooser）入队 → `findTaskCard(keyword)` 找卡片并 `clickRect` 点击卡片切换表单 → 填表 → 立刻点「立即投稿」。点完进入“等待视频上传完后会自动提交”状态后，同页的「添加视频」仍可用；**禁止每视频 newPage 或重新 openUploadPage**（用户明确反对“你不需要重开一个，同一个页面有添加视频”）。B 站该页面上“添加视频”是加视频任务、与“添加分P”并列，不是加同一稿件的分 P。
  - **旧页回收的保守原则**：`decideOldUploadTab` — 处于 uploading/waiting/submitting/waitAuto 的页必须保留（关掉会取消自动提交）；landed 且无卡片才关；`cards > 0` 保留；读不到正文 / 不像干净上传首页一律保守保留。`INSPECT_TAB_EXPR` 用 `innerText || textContent`，正文为空返回 error 而非误判空闲。探针里所有 `document.body.innerText` 必须空安全。
  - **重复点击红线**：`submitStrict` 未拿到正信号绝不盲点第二次；不重复提交已在排队/已提交的视频。
  - **标签页卫生**：Chrome 非正常退出后重启会恢复上一轮空白「点击上传」上传首页；这些页在正文渲染出来后属于干净 idle 首页应关闭，只留正在投稿的页面。清理空闲页只能关“正文含点击上传/拖拽且无上传/等待痕迹”的页。
  - **安装版与源码同步**：改完 `biliUploader` 后要 `npm run check:all` 并本地提交；安装版需在**上传全部落地后**再 `npm run update:local`（会关闭运行中的 App/浏览器，上传中途装会取消自动提交）。
- **录播监控模块（`recording-console/`，改这块先看 `src/main/recordingService.ts` 与 `recording-console/README.md`）**：
  - 录制引擎是内置无头服务 `recorder-engine/`：上游录制后端源码整包内嵌在 `recorder-engine/vendor/recorder-core/`（liveManager、StreamGet、Bilibili/DouYin/HuYa/DouYu/XHS/TikTok Recorder 与弹幕监听包，esbuild 别名构建，来源/许可/补丁见其中 `PATCHES.md`；不依赖外部 biliLive-tools 软件、配置或 `@bililive-tools/*` npm 包），支持全平台且下载器可选 `ffmpeg | bililive（BililiveRecorder.Cli）| mesio`；专用引擎二进制放在 `resources/bin/`（asarUnpack）并由主进程传入 `--bililive` / `--mesio`。FFmpeg 用 App 自带 `@ffmpeg-installer`；只保留录制核心，弹幕录制/封面/转 MP4/通知/上传仍按之前要求固定关闭。主进程 `ensureRecorderEngine()` 负责发现/拉起独立常驻 daemon（写 `userData/recorder/daemon.json`，含随机 token 与 `entryMtimeMs`；引擎包更新时优雅重启），关闭 App 只停控制台，引擎继续录制；`recording-console` 的 `engineClient.js` 作为本地 HTTP 客户端访问引擎（`/recorder/*`、`/record-history/list`），运行时配置键为 `engine`（`engine.base`/`engine.token`），`/api/health` 返回 `engine`，`/api/overview` 的引擎错误字段为 `engineError`，主进程状态字段 `RecordingConsoleStatus.engineOnline`、探活函数 `probeRecorderEngine`，不再依赖 18010 外部程序。
  - 配置分两处：全局录制设置写 `config.json` 的 `recorder` 块（`src/shared/recorderConfig.ts` 校验，主进程唯一写者，引擎轮询热加载；不再读取或导入任何旧 biliLive-tools 配置文件）；房间与运行数据在 `userData/recorder/`：`rooms.json`、`state.json`、`history.jsonl`、`daemon.json`、`logs/`。`recording-console/src/probe.js` 统一媒体探测（ffprobe 可用走 JSON，缺失/失败回退 `ffmpeg -i` 解析），`media.js` 的 `probe()` 与 `server.js` 分辨率探测共用；测试在 `recording-console/test/probe.test.js`。
  - 录播前端是 App 内原生 React 组件（`RecordingConsoleView.tsx` + `components/recording/*`，监控室为独立窗口 `MonitorWallWindow.tsx`），**不要退回 iframe / `?embed=1` / `recording-console/public/`**；渲染层只通过受控 IPC `recording:api` 代理调用 `/api/`，媒体流由 `<video>`/hls.js/mpegts.js 直连回环 `/media/`；合并反代固定关闭，不要恢复 8080/8081 固定端口抢占。
  - 直播流（监控室单格 / 页内直播预览）**默认直连内置录制引擎返回的原始直播地址**：`POST /api/rooms/:id/stream` 只返回 `{ url, protocol }`，FLV 用 mpegts.js（`src/renderer/src/components/recording/livePlayer.ts`，低延迟配置 + 延迟追帧）直接播放，`.m3u8` 用 hls.js；直连播不出来才兜底 `POST /api/rooms/:id/live`（服务端 ffmpeg 转 HLS，延迟高）。不要改回「所有直播都走 ffmpeg 转 HLS」；跟录/点播仍走服务端 HLS/MP4 转封装。
  - 监控室顶部弹幕是**真实抖音直播间弹幕**（沿用上游 DouYinDanma 协议方案，源码在录制组件内）：主进程 `src/main/douyinDanmaku.ts` 取 `live.douyin.com` 游客 Cookie，用 `src/main/douyinWebmssdk.txt`（从 biliLive-tools 原样导出的 webmssdk 脚本，经 `?raw` 内联）生成签名后连接 `webcast/im/push/v2/`，按 PushFrame/Response/ChatMessage 最小 protobuf 解码并回发 ACK/心跳；`src/main/ipc/liveDanmakuIpc.ts` 通过 `live-danmaku:sync` / `live-danmaku:message` 与渲染层 `window.api.syncLiveDanmaku/onLiveDanmaku` 同步订阅，目标携带 `liveId`（`recording-console/server.js` 从 biliLive-tools `liveInfo.liveId` 透出，缺失时主进程从直播间页面解析）。渲染层 `MonitorDanmakuStrip.tsx` 只订阅正在直播的抖音房间，隐藏弹幕即退订断连，不要改回本地假弹幕或让渲染层直连外部接口。
  - 引擎日志异步批量写盘（`recorder-engine/src/index.js`），debug 级逐行日志默认丢弃（排查时设 `VM_RECORDER_DEBUG=1` 才落盘），日志按天+5MB 轮转并保留 14 天；`state.json` 只在状态变化/开始/停止/文件事件时防抖落盘，录制进度不再触发全量写盘。
  - `recordingService.ts` 内置引擎监督器：控制台就绪后每 15s 探活引擎，连续 2 次失败自动重启控制台并拉起新 daemon（5s 起指数退避，最长 60s；`stopRecordingConsole` 停监督器，测试可用 `supervisorIntervalMs` 加速）；`BililiveRecorder.Cli.exe` 首次运行会复制到 `userData/recorder/bin/<size-mtime>/` 再启动，避免其把运行日志写进安装资源目录 `resources/bin/logs`。
  - 录制护栏（`recorder-engine/src/engine.js`）：`config.json` 的 `recorder.maxConcurrentRecordings`（默认 16，0=不限）与 `recorder.minFreeDiskGb`（默认 5GB，0=关闭）；自动检查/手动开始前均校验并发与磁盘余量（不足时 `check-error`/拒绝并报错），录制中每 60s 检查磁盘，低于阈值自动优雅停录并记录状态提示。
  - 历史增量（`recorder-engine/src/history.js` + `recording-console/src/library.js`）：历史按房间建索引；`/record-history/list` 返回 `revision`/`epoch` 并接受 `sinceRev`（只返回 rev > sinceRev 的新增/更新）；console 每轮只拉增量，引擎重启/epoch 变化/旧版引擎自动回退全量 3 页拉取；删除历史会递增 epoch 触发重拉。
  - 录像库增量索引（`recording-console/src/library.js`，配置 `idleScanIntervalMs=60000`、`indexMaxAgeMs=300000`、`indexWatch=true`）：按 owner/merged 目录 mtime + 文件元数据缓存复用扫描结果，不再每 20s 逐文件 stat；`fs.watch`（`persistent:false`，退出 `closeWatchers`）让原地修改/录制增长及时失效；`activeRecordPaths` 始终绕过缓存重新 stat；索引原子持久化到 `<cacheDir>/library-index.json`（损坏/非法版本备份重建，写入节流 30s，退出 flush）；静默无录制时后台刷新按 `idleScanIntervalMs` 跳过，有活跃录制仍按 `scanIntervalMs`。
  - 场次元数据 sidecar（`recorder-engine/src/engine.js` + `recording-console/src/library.js`）：引擎在文件创建/完成时写同目录 `<video>.meta.json`（liveId/title/owner/platform/liveStartTime/recordStartTime/recordEndTime/durationSec/status，原子写）；录像库扫描时读取 sidecar（随目录缓存复用，不额外 stat），历史表为空或引擎重启后仍能拿到 liveId 并跨时间归并同一场（`decorate().live.source === 'meta'`）；测试见 `recording-console/test/sidecar.test.js` 与引擎回归。
  - 媒体任务让路（`recording-console/src/media.js`，配置无新增字段）：`server.js` 后台刷新时调用 `setActiveRecordingCount(活跃录制数)`；录制活跃时转封装并发按 `computeRemuxLimit` 让出（至少保留 1 路），HLS 会话上限按 `computeHlsMaxSessions` 收紧（保留 ≥2 路看直播），HLS 空闲回收阈值按 `computeHlsIdleTimeoutMs` 减半（下限 15s）；所有经 `trackProc` 的 ffmpeg 子进程设为低于正常优先级（失败静默）；App 自带 `@ffmpeg-installer` 为老构建，**不要给它的 ffmpeg 传 `-stats_period`**（会 Unrecognized option，进度用 `-progress pipe:1` 默认节拍）；`healStalePlaylists` 对已退出的跟录会话（老 ffmpeg 遇到 index.m3u8 被占用会直接退出）会在源文件仍新鲜时最多重拉 5 次；测试见 `recording-console/test/media-scheduling.test.js`。
  - 控制台无外部依赖（也不读取旧 biliLive-tools 配置）：`recording-console/src/config.js` 的 `passKey()` 只读运行时 `engine.token`，`ffmpegPath()/ffprobePath()` 只读运行时 `ffmpegPath/ffprobePath`（缺省用 PATH 的 `ffmpeg/ffprobe`），不再读旧 `appConfigPath` 或猜测旧安装目录；`merger.js` 已删除、`mergerProxy.js` 只保留 `sameOriginWriteAllowed`；测试夹具优先使用 `@ffmpeg-installer/ffmpeg`，旧 `blt.*` 命名已全部移除（`blt.js`→`engineClient.js`、运行时配置 `blt`→`engine`，内置引擎返回给前端的房间字段不含 `auth`/`cookie`，`updateRecorder`/`addRecorder` 传入的 `cookie` 不写 `rooms.json`）。
  - 录播 Cookie 密钥拆分（`src/main/recorderSecrets.ts`）：明文 Cookie 只存 `userData/recorder/secrets.json`（`{ platformCookies: { bilibili/douyin/... 小写平台键 }, roomCookies: { 'Provider|channelId' } }`，原子写 + chmod 600，损坏备份 `.corrupt-*.bak`）；`config.json` 的 `recorder.<platform>.cookie` 与 `userData/recorder/rooms.json` 的 `rooms[].cookie` 落盘一律为空/删除；`config.ts` 保存时 `syncRecorderCookiesToSecrets`（`***` 占位沿用已有、非空更新、空值删除）并 `stripRecorderCookiesForDisk`，加载时 `applySecretsToRecorderConfig` 合并回内存；启动时 `migrateLegacySecretsOnStartup` 把旧版残留在 config.json/rooms.json 的明文 Cookie 一次性搬入 secrets 并清除（旧 biliLive-tools 迁移直接抽到 secrets）；引擎通过 `--secrets` 读取并在 `engine` 配置/密钥变化时热加载，房间级 Cookie 只从 secrets/内存取；测试 `tests/recorderSecrets.test.ts`、`tests/configRecorderSecrets.test.ts` 与引擎回归。
  - 诊断报告接入引擎指标（`src/main/recorderMetrics.ts` + `diagnosticsIpc.ts`；`historyEpoch` 为字符串，已按字符串白名单清洗并在「历史版本」行展示）：`fetchRecorderMetrics(userDataDir)` 读 `userData/recorder/daemon.json` 的 port/token 请求 `/metrics`（1.2s 超时，白名单标量字段，失败返回 null 不抛）；`diagnostics:getReport`/`exportReport` 用 `store.buildReport(day, { engineMetrics })` 在「今日概览」后插入 `## 录制引擎指标` 段；事件追加时落盘的日常报告不附加指标（保持同步写盘不变）；测试 `tests/recorderMetrics.test.ts` 与 `tests/diagnosticsStore.test.ts`。
  - 配置双端一致性：`tests/recorderConfigSync.test.ts` 校验 `src/shared/recorderConfig.ts` 与引擎 `normalizeRecorderConfig` 默认值/规范化结果一致（改任一侧默认值或字段必须同步另一侧并重建引擎产物）。
  - 录播设置页（`src/renderer/src/components/recording/SettingsPanel.tsx`）：可编辑 `config.json` 的 `recorder` 块（自动录制、引擎类型、保存目录、文件名模板、检查/并发/分段/重试、最大同时录制数、最小磁盘余量、视频格式、日志级别、各平台画质/格式/编码/代理/双屏/Cookie）＋「录制引擎状态」实时指标（`GET /api/engine/metrics` → `engineClient.getMetrics()` → 引擎 `/metrics`，失败返回 `{ metrics: null }`）。读写走 `window.api.loadConfig()/saveConfig({ recorder })`；**主进程 `config:load` 回显前必须用 `maskRecorderSecrets` 脱敏 Cookie**（渲染层只看到 `***`：原样提交=沿用密钥、空串=清除、新值=覆盖，由 `syncRecorderCookiesToSecrets` 落 secrets.json）。表单初值只在挂载/保存/手动重读时同步，5 秒轮询只刷新只读信息，不得重置编辑中的表单。**平台扫码登录**：各平台登录 Cookie 字段支持「扫码登录」——主进程 `src/main/platformLogin.ts` 打开独立登录窗口（`persist:vm-platform-login-<platform>` partition，仅允许 http(s) 导航、禁止弹新窗），渲染层 Modal 确认后经 IPC `recorder:platformLoginFinish` 读取该平台 Cookie（`src/shared/platformLogin.ts` 的 `buildCookieHeader` 按域名过滤/拼接并检测典型登录凭据）回填表单，取消走 `recorder:platformLoginCancel` 关闭窗口（退出应用 `closeAllPlatformLogins`）；`platformLoginStart` 为单例窗口；虎牙设置页暂无 Cookie 字段。
  - 房间级覆写（RoomsPanel 编辑弹窗）：`PUT /api/rooms/:id` 支持 `quality` / `segment` / `recorderType`（传 `null` 清除覆写跟随全局）；`recorder-engine/src/resolve.js` 优先房间显式 `quality` 与合法 `recorderType`；引擎 `clientRecorder` 暴露 `overrides`（仅 rooms.json 实际配置项），控制台 `/api/rooms` 映射透传；测试见引擎回归「房间级覆写」用例。
  - 录完即合（`src/main/autoMergeCompleted.ts` + `recording-console/src/library.js` `listMergeCandidates` + `GET /api/merge-candidates`）：App 运行期间每 30s 拉取已结束场次（`kind=record`、`!recording`、`endMs > since`），按 `genSessionBaseName` 命名输出到 `outputFolder`，成功后 `recordMergedSessionFromPaths`；首启在 `userData/auto-merge-after-record.json` 记录 `since = now - 10min` 防止批量合并历史场次；每场去重 key `id:endMs`，`merged/exists/partial` 永久跳过、`error` 冷却 5 分钟且最多 3 次；单 tick 串行最多 5 场、skip 当 `getIsMerging()`；配置 `config.json.autoMergeAfterRecord`（默认开启，仅显式 `false` 关闭；主设置抽屉「合并 → 录完自动合并」开关）。
  - 录完即合（App 关闭后台接管，`recorder-engine/src/autoMerge.js` + `src/main/daemonMergeSync.ts`）：主进程每 20s 写 `userData/app-heartbeat.json`（`{ts,pid}`，退出写 `{ts:0,stopped:true}`）；引擎 `runDaemonAutoMerge` 每 30s tick，仅当心跳过期(>90s)/stopped/缺失且 `appConfig.autoMergeAfterRecord !== false`、`outputFolder` 存在时，从自身 history 的 `status='completed'` 记录分组已结束场次（同 live_id 或 30min 链式归并，跳过活跃房间/文件，延迟 90s、仅 24h 内；命名规则与主进程 `genSessionBaseName` 一致），用 FFmpeg concat `-c copy -movflags +faststart` 合并到输出目录；状态去重/重试记录在 `dataDir/daemon-merge-state.json`，成功后追加 `dataDir/daemon-merges.jsonl`。App 启动/运行期间主进程 `createDaemonMergeImporter` 每 20s 增量导入该日志（持久化偏移），记录 `mergedSessions` 并对 10 分钟内完成的条目发系统通知。**App 运行时主进程 `autoMergeCompleted` 负责、关闭后引擎接管，同一时刻只有一方执行**。
  - 后台维护（`src/main/index.ts` `startBackgroundMaintenance`）：启动 8s 后与每 6h 调 `createRecorderBackup({ userDataDir })` 备份 `config.json / recorder/{rooms.json,secrets.json,history.jsonl}` 到 `userData/recorder/backups/<YYYYMMDD-HHmmss>/`（24h 节流、保留 7 天/最多 10 份、tmp→rename 原子生成，模块 `src/main/recorderBackup.ts`）；每 20s 用 `/api/overview.rooms.recording` 控制 `powerSaveBlocker`（`prevent-app-suspension`）在录制中阻止系统睡眠。
  - 录播状态推送（`recordingService.ts` `subscribeRecordingUpdates` + `index.ts` 广播 IPC `recording:updated` + preload `window.api.onRecordingUpdated`）：写操作成功/force 刷新/控制台概览变化（每 3s 轻量对比 `/api/overview` 签名）/引擎自动重启时推送到所有窗口；`RecordingConsoleView`/`MonitorWallWindow`/`VideosPanel` 订阅后 200–300ms 防抖刷新并把手动兜底轮询放宽（5s→15s、8s→20s，推送不可用时保持原间隔），页面隐藏时跳过、恢复可见仍立即刷新。
  - 系统通知（`src/main/notifier.ts` `showSystemNotification`）：录完自动合并完成、录制磁盘剩余低于 `recorder.minFreeDiskGb`（30 分钟最多提醒一次）时弹 Electron 系统通知；不可用/异常静默降级。
  - 封面预热：录制引擎在 `videoFileCompleted` 里异步用 ffmpeg 截取封面（`-ss 2`，无帧时回退 `-ss 0`，480 宽 JPEG，20s 超时）到 `userData/recorder/thumbs/<sha1(videoFile)>.jpg`，并在 sidecar 写 `thumb`；`library.js` 的 `readSidecarFor` 读取 `thumb`（磁盘索引 `normalizeIndexEntry` 保留 meta，重启命中索引也不丢），`media.ensureThumb` 优先复用 `session.meta.thumb`（存在且 >0 字节），老场次按需现截时按探测时长的 10%（2~30 秒）取帧避免长直播开头黑屏；录制中场次封面响应 `Cache-Control: no-cache`，前端缩略图 URL 带 `?v=<totalSize>` 让封面随录制推进刷新。
  - 引擎指标趋势：新增 `src/main/metricsHistory.ts`（`userData/recorder/metrics-history.jsonl`，60s 采样由 `index.ts` `startBackgroundMaintenance` 经 `/api/engine/metrics` 写入，>5000 行或 >1.5MB 时裁剪为最近 3 天/最多 4000 行）；诊断报告 `getReport/exportReport` 附带最近 24h 摘要行（峰值 RSS/事件循环延迟/最高同时录制路数）；`formatRecorderMetricsSection(metrics, trend?)` 无 trend 输出不变。
  - 任务栏/托盘反馈：合并与转码进度通过 `mainWindow.setProgressBar` 显示在任务栏（完成/失败清除）；托盘提示在录制中显示「录制中 N 路」。
  - 录像回放分段秒开与原生播放器（`recording-console/src/playbackApi.js`、`src/renderer/src/components/recording/SegmentedVodPlayer.tsx` / `segmentPlayer.ts` / `RecordingPlayerWindow.tsx`、`src/main/index.ts`）：`GET /api/videos/:id/segments` 返回按序分段 Range 清单（时长探测失败时按平均码率估算，剔除 <1 秒且 <512KB 的断流碎片段避免 MSE 初始化失败，全为碎段时保留原清单；每段保留原始 `index` 用于 `?file=N`），播放器逐段直读 `/media/raw/:id?file=N`（FLV/TS 走 mpegts.js，MP4 走原生；**不要给 mpegts 传 `cors:false`**，否则 fetch 变 same-origin 被跨域拦截；单段失败/解不开自动跳到下一段最多连续 3 次），支持章节跳转/倍速/±10s/进度记忆（localStorage `vm-rec-vod-progress`）/截图（`GET /api/videos/:id/frame`）/画中画/全屏/快捷键；仅清单不可用时回退 `/play` 整场转封装（旧回归用例「flv 场次仍走转封装」保持成立）。**媒体流 CORS**：`/media/*` 只对本地来源（`null`/`localhost`/`127.0.0.1`/`[::1]` 的 http(s)）回显 `Access-Control-Allow-Origin` 与 `Range` 允许头，绝不回 `*`，`/api/*` 维持无 ACAO（跨域仍只能走主进程 IPC）。跟录 `startTailPump` 经 `pickNextTailFile` 在录制切段时自动续读下一段。设置页「回放与缓存」走 `GET/PUT /api/cache` 与 `POST /api/cache/clear`（白名单仅 `cache.mp4MaxBytes`/`remuxConcurrency`/`hls.maxSessions`/`hls.segmentSeconds`/`hls.listSize`，`mp4MaxBytes=0` 表示不限制；清理只删可再生的预览缓存并跳过活跃转封装与 60 秒内新文件，不碰录制原片）；回放页「合并这一场」走 `/api/videos/:id/files` + IPC `recording:mergeVideo`（校验路径在输入目录内、命名复用 `genSessionBaseName`），「下载完整 MP4」复用 `/play`。独立播放器窗口由 IPC `recording:openPlayer` 打开 `#recording-player` 单例窗口（只接受当前录播服务回环地址与白名单 videoId，F9 置顶 / F11 全屏；打开成功后主窗口调用 `closePreview()` 停止并关闭页内预览，避免两路同时播放）；播放器拿到 `videoWidth/videoHeight` 后经 IPC `recording:resizePlayer` 按视频宽高比自动调整窗口内容尺寸（主进程保持窗口中心、外框夹进当前显示器工作区，竖屏自动变窄高，最小 320×240）；主进程 `registerMediaGlobalShortcuts` 转发系统媒体键（`MediaPlayPause`/`MediaTrackNext`/`MediaTrackPrevious`/`MediaStop` 与 `CmdOrCtrl+Alt+P`），渲染层 `navigator.mediaSession` 接入 Windows SMTC。回放页 `PreviewDock` 支持「收起画面」折叠成标题栏与底部拖拽分隔条调预览高度（`vm-rec-preview-split` localStorage，双击恢复默认）；小窗口（宽 ≤1180 或高 ≤820）启用紧凑模式（页头/标签栏/内边距压缩、预览高度自适应 46vh/380px 且较矮窗口 40vh/320px、窄窗侧栏横向只留头像名字），设置页平台字段用 flex 换行（`flex:1 1 236px; max-width:460px`，Cookie 整行）避免下拉截断。测试见 `tests/segmentPlayer.test.ts`、`tests/segmentedPlayback.test.tsx`、`recording-console/test/playback-optimizations.test.js`、`tests/platformLogin.test.ts`。
  - 手机端控制面板（`src/main/controlServer.ts` + `mobilePanel.html` / `mobilePanel.client.js`，UI 3.0）：主导航与桌面端对齐，底部 4 个 tab「工作台 / 录播 / 已合并 / 设置」，登录后默认进「工作台」；**手机端视频播放全部为页内卡片**（已合并预览 `#uploadPreviewCard`、回放 `#recPlayerOverlay` 都在各自页面流内，不再有全屏遮罩，不锁 body 滚动，切走页面自动收起回放）；顶栏不再用 `env(safe-area-inset-top)`（夸克等浏览器会误报成状态栏高度导致顶部巨大空白）；`/api/status` 空闲时不再渲染常驻状态卡（扫描/合并进行中才在工作台显示进度卡），已合并数量用「已合并」tab 角标展示，投稿状态区并入「已合并」页。工作台分组点击展开分段 + 「合并此组」（二次确认）；录播含「房间管理 / 录像回放」子页签（概览/房间状态/筛选搜索、开始/停止/切割/监控开关/备注/删除、粘贴文案或房间号添加直播间 resolve + POST）；录像回放优先走分段秒开（`GET /api/recorder/videos/:id/segments`，MP4 原生 / FLV·TS 按需加载 `/mobile-assets/mpegts.js`——主进程运行时从 `node_modules/mpegts.js/dist/mpegts.js` 读取（**禁止用 `?raw` 导入 node_modules 依赖**：electron-vite 会 externalize 成运行时 require("…?raw") 致主进程启动崩溃；安装版从 `resources/app.asar` 内读），支持上一段/下一段/±10s/倍速/进度记忆 `vmVodProgress:<id>`，单段失败自动跳下一段最多 3 次），分段不可用时回退 `/api/videos/:id/play` 轮询 40s；已合并页预览 `<video controls playsinline>` 走 `/api/video-stream`；**媒体票据**：部分手机浏览器原生 `<video>` 请求不带 Cookie 也无法加 X-Token，故已登录页用 X-Token 调 `POST /api/media-ticket` 换取资源绑定、10 分钟过期的随机票据（`?mt=`，不是会话令牌，只允许 `/api/video-stream?name=...` 与 `/api/recorder/media/...` 两类资源，清会话时同步清票据），`/api/video-stream`、`/api/recorder/media/*` 验票放行（**不要用 `req.on('close')` 释放读流**：Node 16+ 请求体收完就触发，会立刻断流，必须用 `res.on('close')`）。后端 `/api/recorder/*` 由 `handleRecorderProxy` 代理（play/segments/files 只读，follow/remux/stop 写；JSON 中 `/media/...` 自动改写为 `/api/recorder/media/...`；`/api/recorder/media/*` 与 thumb 透传 Range；SSE `/api/recorder/events` 转发 `subscribeRecordingUpdates`）；页面用 fetch 流 + X-Token 订阅事件（断开 3s 重连），房间管理兜底轮询 5s/10s；`recordingService` 导出 `getRecordingConsoleOrigin()`。手机面板交互与 DOM 由 `tests/mobilePanelUi.test.ts`（jsdom 冒烟）+ `tests/recorderMobileProxy.test.ts` + `tests/controlServerAuth.test.ts` 覆盖。按用户要求不做手机推送提醒。
  - 主进程 API 合并与前端轮询：`requestRecordingApi` 对只读 GET（`/api/rooms` 非 force、`/api/overview`、`/api/videos`、`/api/videos/owners`、`/api/config`、`/api/hls`）做 1.2s TTL 浅拷贝缓存 + 并发去重；任意写操作/`force=1`/启停控制台清缓存；录播页 8s 状态轮询与视频页/主轮询在 hidden 时暂停、恢复可见立即刷新并做 in-flight 防重入；监控室恢复可见立即刷新；导出 `invalidateRecordingApiCache()/getRecordingApiCacheStats()/notifyRecorderConfigChanged()`。
  - 引擎可观测/安全/退避/升级保护：`/` 只返回最小存活信息；全部接口校验回环 Host；`POST /reload`（token）触发配置热加载（`config:save` 成功后 `notifyRecorderConfigChanged()` 主动调用，1.5s `watchFile` 仅兜底）；`GET /metrics`（token）返回 RSS/heap/事件循环延迟 p99/活跃录制数/退避房间数/历史 revision+epoch；房间检查失败按检查间隔指数退避（上限 5 分钟，手动开始/切割重置）；引擎包更新时若有活跃录制则暂缓切换（`/metrics` 探测），避免切段。vendor 补丁与升级步骤见 `recorder-engine/vendor/recorder-core/PATCHES.md`。
  - `recordingService.ts` 的 READY 行解析、回环 URL 校验、随机端口和原子配置写入属于安全边界；打包用 `recording-console/**`、`recorder-engine/build/**`、`resources/**` 白名单 + asarUnpack（排除测试用 `engine-api.cjs`），`verify:pack` 必须继续校验 `server.js`、`src/` 核心模块、`recorder-engine/build/recorder-engine.cjs` 与 `resources/bin/` 专用引擎存在。
- **数据安全**：
  - 自动清理默认关闭（`cfg.autoCleanEnabled === true` 才跑），清理走回收站；合并覆盖输出用原子 rename + 备份回滚，绝不先 `unlink` 原文件。
  - `config.json` 损坏时备份 `.bak` 并拒绝写入，绝不拿 `{}` 覆盖用户配置。
  - 视频上传在 CDP 下只走真 file chooser（`isTrusted`），严禁对主视频 input 补发 `input/change`（实测会重复入队多张同名卡片）。
  - 提交代码：一次提交一个主题，**绝不 `--no-verify`**；**默认只在本地 commit，未经用户明确要求绝不 `git push` 或推送 tag**（云端 CI 已移除，不要把代码推上去"跑测试"）。

## 6. 配置迁移与合并后动作行为矩阵

### 配置版本迁移（`src/shared/configMigrations.ts`）
- `config.json` 含 `configVersion`（当前 `CURRENT_CONFIG_VERSION = 2`；v2 删除扩展投稿旧字段 `uploadEngine` / `pluginLinkage` / `autoCloseBrowser`，统一走 CDP）。录播全局设置位于 `config.json` 的 `recorder` 块（可选块，不参与版本号迁移；字段模型见 `src/shared/recorderConfig.ts`；`savePath` 为空时沿用第一个输入目录）。`loadConfig()` 读到低版本时执行 `migrateConfigData()` 迁移并原子回写（自动同步 `lastConfigMtime` 防 watcher 自触发）。
- 以后做删字段/改含义类结构变更时：**递增 `CURRENT_CONFIG_VERSION` 并在 `migrateConfigData` 里加对应 `fromVersion < N` 分支**。不要删用户显式设置的开关；遇到高于当前版本的 `configVersion` 原样保留不降级。

### 合并后动作决策（`src/shared/postMergePlan.ts` → `computePostMergePlan`）
`Home.tsx`（手动合并后）与 `autoMerge.ts`（定时合并后）都通过它决策。矩阵如下：

| 场景 | 前置开关条件 | 结果动作 |
|---|---|---|
| 任意 | `successCount <= 0`（无成功产出） | 不打开目录、不投稿、不关 App |
| 手动合并 | `autoOpenFolder` 且有输出目录（与是否投稿无关） | 打开输出目录（会话内首次） |
| 手动合并 | `autoOpenWebsite=false` | 仅保留上面的打开目录动作，模式为 `none` |
| 手动合并 | `autoOpenWebsite=true` | 执行 CDP 投稿，**仅投稿成功且 `autoCloseApp=true`** 才 `forceQuit`；CDP 失败绝不关 App |
| 定时自动合并 | `autoMergeUpload=true` | 走 `uploadMergedFiles` 执行 CDP 投稿；**定时任务永不自动退出 App**（`closeAppOnDone=false`） |
| 定时自动合并 | `autoMergeUpload=false` | 只合并，不投稿 |
