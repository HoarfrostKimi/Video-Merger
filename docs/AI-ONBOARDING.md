# AI 项目交接与快速上手指南（AI-ONBOARDING）

> **本文件写给任何一个刚接手本项目的 AI**：目标是在 10 分钟内看懂这个软件怎么跑、数据怎么流、想改某个功能应该改哪个文件、改完怎么证明自己没改坏。
> 维护约定：本文件提到的反引号源码/测试路径会被 `npm run check:docs` 自动校验**真实存在于磁盘**（路径失效会报错），改文件名或移动文件时请同步更新本文件并运行 `npm run map` 刷新 `CODEMAP.md`。

---

## 1. 30 秒看懂这个项目

- **一句话定位**：把录播软件（录播姬、BililiveRecorder 等）产出的 FLV 分段文件按「直播场次」智能分组，用 FFmpeg 无损合并成 MP4，并支持定时自动合并、手机局域网控制、自动上传到 B 站。
- **技术栈**：Electron 33（主进程 Node 22）+ React 18 + Ant Design 5（桌面界面）+ TypeScript 5（`strict: true`）+ electron-vite 构建 + Vitest 4 测试 + FFmpeg（内置 `@ffmpeg-installer/ffmpeg`）+ 配套 Chrome MV3 扩展（原生 JS ES Module + esbuild 打包）。

### 1.1 运行时的 5 个部分

| 部分 | 位置 | 职责与关键事实 |
|---|---|---|
| **主进程（Main）** | `src/main/` | 所有核心逻辑：扫描分组、调 FFmpeg 合并、配置读写、自动清理、定时合并、手机控制 HTTP 服务、给扩展供文件的 HTTP 服务、CDP 投稿器。入口 `src/main/index.ts` |
| **Preload 桥** | `src/preload/index.ts` | `contextIsolation: true` 下只通过 `contextBridge` 暴露一个受控对象 `window.api`，内部走 `ipcRenderer.invoke` 并自动解包 `{ success, data, message }`。类型声明在 `src/renderer/src/env.d.ts` |
| **渲染层（React）** | `src/renderer/src/` | 桌面 UI。主页面 `src/renderer/src/pages/Home.tsx`（持有大量状态、轮询与合并后动作）；设置抽屉 `src/renderer/src/pages/SettingsDrawer.tsx`；表格与各弹窗在 `src/renderer/src/components/` |
| **Chrome 扩展（MV3）** | `bilibili-extension/` | **独立 npm 包（有自己的 `package.json` 和 `node_modules`）**，源码在 `bilibili-extension/src/content/`，用 esbuild 打包成单文件 `bilibili-extension/dist/content.js`（**该产物被 git 跟踪**）。不随安装包分发，用户手动在 `chrome://extensions` 加载目录 |
| **手机控制 HTTP 服务 ×2** | `src/main/controlServer.ts`、`src/main/fileServer.ts` | ① 手机控制服务（默认端口 9820，`controlEnabled` 开启时监听 `0.0.0.0`）；② 文件服务（随机回环端口 `127.0.0.1`，仅供扩展下载待投稿视频与回报完成信号） |
| **内置录播工作区** | `recording-console/` + `src/main/recordingService.ts` + `src/renderer/src/components/RecordingConsoleView.tsx` + `src/renderer/src/components/recording/` | 主进程用独立 Node 子进程托管录播服务（只提供 `/api` 与 `/media`，只监听 `127.0.0.1` 随机端口）；App 内是原生 React「录播」页（房间管理 / 录像回放 / 录播设置），「监控室」是独立原生窗口 `src/renderer/src/components/MonitorWallWindow.tsx`；录制引擎是内置无头常驻服务 `recorder-engine/`（独立 Node 进程，只读 `config.json` 的 `recorder` 块），关闭 App 不结束它 |

### 1.2 两种投稿引擎对比（最容易改错的地方）

软件设置项 `uploadEngine` 决定用哪种方式发 B 站视频（默认 `'extension'`，UI 推荐 `'cdp'`）：

| 维度 | `'cdp'`（主进程接管浏览器） | `'extension'`（浏览器扩展） |
|---|---|---|
| 核心入口 | `src/main/index.ts`（部分独立系统/文件服务 IPC 已拆到 `src/main/ipc/`）与 `runCdpUploadInner` → `src/main/biliUploader/index.ts` 的 `runBiliUpload` | 主进程注册 `fileServer` 后 `shell.openExternal` 打开带 `autoFiles` 参数的投稿页；扩展接管 |
| 浏览器 profile | 默认独立 profile `AppData/Roaming/video-merger/bili-profile`（首次需扫码登录一次） | 用户系统默认浏览器日常 profile（装扩展的那个浏览器） |
| 文件怎么进页面 | CDP `DOM.setFileInputFiles` 走真 `Page.fileChooserOpened`（`isTrusted=true`） | 扩展 content script 内 `fetch` 下载 Blob 后 `DataTransfer` 写入 `input.files` 派发 `change` |
| 封面 | FFmpeg 先截好 4:3 与 16:9 两张 JPG（`src/main/biliUploader/frame.ts`），再走**点画布激活 + 上传封面真 chooser** 老方案 | 扩展内 WebCodecs 或 `<video>` 截帧（`bilibili-extension/src/content/steps/cover.js`） |
| 完成判定与关 App | 表单填完立刻点「立即投稿」（早投不等上传），拿到 `waitAuto` / `submitting` 正信号即视为受理并返回；多视频同页顺序投（第 2 个起点「添加视频」+ 点卡片切表单）；CDP 成功且 `autoCloseApp=true` 才 `forceQuit` | 扩展只有 `summary.failed === 0` 才发一次性 `doneToken`；App 轮询 `checkUploadDone` 为真才按开关处理 |

---

## 2. 三条核心数据流（改代码前先看上下游）

### 数据流 A：桌面手动合并

1. 扫描与分组：主进程 `src/main/scan.ts` 的 `performScan`（文件名解析 `parseFileName`、录制中过滤 `isGroupRecording`）→ 双目录经 `src/main/scanUtils.ts` 的 `mergeScanGroups` 合并去重 → `src/main/scanUtils.ts` 过滤与已合并判定（`src/main/mergedFiles.ts` 的 `isSessionMerged`）。
2. 发起合并：`src/renderer/src/pages/Home.tsx` 的 `handleMerge`（有 `isMergingRef` 锁与重名确认）→ `window.api.batchMergeVideos`（`src/preload/index.ts`）→ IPC `video:batchMerge`（`src/main/index.ts`）→ `src/main/ffmpeg.ts` 的 `mergeVideos`（stream copy、磁盘预留 `evaluateDiskReservation`、原子替换与进度行缓冲）。
3. 合并后记账：只有 `src/main/scanUtils.ts` 的 `isFullMergeComplete` 为真才记 `mergedSessions`（部分文件被跳过的不整场标记），并失效缓存、刷新已合并列表。
4. 自动后处理：`src/renderer/src/pages/Home.tsx` 调用共享纯函数 `src/shared/postMergePlan.ts` 的 `computePostMergePlan` 得出统一动作计划（行为矩阵见 `AGENTS.md` 第 6 节；手动合并会受会话内「只自动触发一次」的 ref 控制）。

### 数据流 B：扩展联动投稿（`uploadEngine = 'extension'` 且开启插件联动）

1. 主进程 `src/main/fileServer.ts` 的 `registerFilesForServe` 为每个文件签发随机 `fileId` + `downloadToken`，并给本批次一个批次级 `doneToken`（新批次自动重置完成状态）。
2. 主进程打开 `https://member.bilibili.com/platform/upload/video/frame?autoFiles=<编码后的 URL 列表>`。
3. 扩展入口 `bilibili-extension/src/content/index.js`：先 `history.replaceState` 抹掉地址栏 `autoFiles` 防刷新重投 → `bilibili-extension/src/content/core/autoFilesGuard.js` 严格校验只允许 `http://127.0.0.1:<port>` 且 hex 令牌长度匹配。
4. 扩展把文件列表包装成惰性对象 `{ name, load }` 交给 `bilibili-extension/src/content/flow.js` 的 `batchUpload`——**轮到第几个才用流式下载拉第几个文件**，不一次性囤积整批 Blob。
5. 每个视频走 `bilibili-extension/src/content/steps/` 下的 `upload` / `form` / `cover` / `submit` 步骤（声明、可见范围、提交全部 fail-closed；风控与草稿恢复由 `bilibili-extension/src/content/steps/safety.js` 处理）。
6. **只有 `summary.failed === 0` 且全成功**，扩展才请求 `http://127.0.0.1:<port>/?signal=done&token=<doneToken>`（`fileServer` 单次消费令牌防重放）；App 轮询 `fileServer` 的完成状态后按 `computePostMergePlan` 决定是否关 App。

### 数据流 C：CDP 投稿（`uploadEngine = 'cdp'`）

1. `src/main/biliUploader/browser.ts` 校验端口与 profile，`launchBrowser` 拉起/接管带 `--remote-debugging-port=9333` 的 Chrome/Edge（写自有 profile 的 `Local State` 开 `background_mode`）。
2. `openUploadPage` 先建新标签再按 `decideOldUploadTab` 保守回收空闲旧标签，最后 `Page.navigate` 到投稿页。
3. `src/main/biliUploader/driver.ts` 的 `Driver` 通过 `Page.createIsolatedWorld` 在**隔离世界**注入 `src/main/biliUploader/pageAgentSource.js`（网页自己的脚本读不到 `__biliAgent`）。
4. `src/main/biliUploader/uploader.ts` 的 `BiliUploader.runBatch` → `runSingleVideo`（**旧版同页流程，用户已锁定勿改**：第 1 个视频走主上传区真 file chooser 注入；第 2 个起在当前页点「添加视频」`setFileViaAddVideo` 入队 → `findTaskCard` 找卡片并 `clickRect` 切表单，**绝不每视频新开标签页**）：填标题（`parseTitle` 剥日期与合并版后缀，80 字上限）/创作声明/可见范围 → **封面走老方案 `fillCoverSlot`** → `verifyBeforeSubmit` 终检 → `submitStrict`（**填完立刻点「立即投稿」，不等上传完成**；拿到 `waitAuto` / `submitting` 正信号即视为受理并返回，未拿到正信号绝不盲点第二次，出二次确认弹窗报错交人工），该页保持打开由 B站 排队自动提交。
5. 失败策略：文件已进入页面队列后失败（或断连）**立即中止后续任务防串稿**；失败时截图存到 `userData/bili-cdp-logs/` 并写日志到 `userData/bili-cdp.log`（首行带构建 commit 信息）。

---

### 数据流 D：内置录播工作区（左侧「录播」）

1. `src/main/index.ts` 应用就绪后先执行 `migrateLegacySecretsOnStartup()`（把旧版 config.json / rooms.json 中残留的明文 Cookie 搬入 `userData/recorder/secrets.json` 并清除原文件），再尝试 `migrateLegacyRecorderOnStartup()`（首次启动从旧 `%APPDATA%/biliLive-tools/appConfig.json` 导入 `recorder` 配置、`recorder-engine` 房间与平台/房间 Cookie 到 `config.json`、`userData/recorder/rooms.json` 与 `secrets.json`，原文件备份），再调用 `startRecordingConsole()`；`src/main/recordingService.ts` 通过 `ensureRecorderEngine()` 发现或拉起常驻无头引擎 `recorder-engine/build/recorder-engine.cjs`（`ELECTRON_RUN_AS_NODE=1` + detached，随机端口 + token，写 `userData/recorder/daemon.json`），并把引擎地址/token、FFmpeg 路径与目录写入 `userData/recording-console/config.json`，再 fork `recording-console/server.js`（只监听 `127.0.0.1` 随机端口，只提供 `/api` 与 `/media`）。
2. 控制台子进程 stdout 输出 `__RECORDING_CONSOLE_READY__ {"port":...}`，主进程解析并校验回环 URL 后通过 `recording:getStatus` 返回渲染层；`src/renderer/src/components/RecordingConsoleView.tsx` 渲染原生 React 工作区（`RoomsPanel.tsx` 房间管理、`VideosPanel.tsx` 录像回放、`SettingsPanel.tsx` 录播设置、`QuickAddModal.tsx` 快捷添加，均在 `src/renderer/src/components/recording/`），接口统一走主进程受控 IPC `recording:api` 代理，媒体流（`<video>` / hls.js / mpegts.js）直连回环 `/media/` 或原始直播地址。引擎内部：`recorder-engine/src/engine.js` 引用 `recorder-engine/vendor/biliLive-tools/packages/` 里整包拷入的 biliLive-tools 4.3.0 录制后端（liveManager、StreamGet、全部平台 Recorder），支持 ffmpeg / bililive / mesio 三种下载器（专用引擎在 `resources/bin/`，通过 `--bililive` / `--mesio` 传入）；录制文件、`history.jsonl` 与 `state.json` 写 `userData/recorder/`。
3. 「打开监控室」由主进程开独立窗口 `src/renderer/src/components/MonitorWallWindow.tsx`（单例；内含 `MonitorWall.tsx` / `MonitorWallCell.tsx` / `MonitorDanmakuStrip.tsx`，布局与每房间跨度存 localStorage `vm-rec-monitor-wall-v2`，纯函数在 `monitorWallLayout.ts`；顶部弹幕由主进程 `src/main/douyinDanmaku.ts` + `src/main/ipc/liveDanmakuIpc.ts` 按 biliLive-tools 的 DouYinDanma 方式（webmssdk 签名 + `webcast/im/push/v2/`）订阅抖音直播间真实弹幕并经 `live-danmaku:sync`/`live-danmaku:message` 转发，纯逻辑在 `monitorDanmaku.ts`）；监控室与页内直播预览走 `liveStream.ts` + `livePlayer.ts`：拿 biliLive-tools 原始直播地址（FLV）用 mpegts.js 直连播放，直连失败才兜底服务端 HLS。`recording-console/src/engineClient.js` 作为本地 HTTP 客户端调用内置录制引擎的接口（`/recorder/*`、`/record-history/list`），`library.js`/`media.js` 负责场次归并与 HLS/转封装；媒体探测统一走 `recording-console/src/probe.js`（ffprobe 可用优先，缺失/失败回退 `ffmpeg -i`，`media.js` 与 `server.js` 分辨率探测共用）。
4. 失败时渲染层显示「重启录播服务」调用 `recording:retry`；关闭 App 只停控制台子进程，常驻录制引擎继续录制（引擎包更新时主进程通过 `/shutdown` 优雅重启旧引擎）。打包由 `electron-builder.yml` 的 `recording-console/**`、`recorder-engine/build/**`、`resources/**` + `asarUnpack` 带入，`verify:pack` 校验服务入口、引擎产物与专用引擎二进制存在。

## 3. 「我想改 X」去哪里改 + 跑哪组测试（速查表）

> 表内测试文件都可直接通过 `npm run test:unit -- <测试文件路径>` 单独快速跑；全部改完仍要跑 `npm run check:all`。

| 你想修改什么 | 主要改动文件（去这里改） | 必须配套跑/更新的测试与命令 | 特别注意的红线 |
|---|---|---|---|
| 录播文件名解析、分组、场次识别 | `src/main/scan.ts`（`parseFileName`、`performScan`）、`src/main/scanUtils.ts` | `tests/parseFileName.test.ts`、`tests/fileGrouping.test.ts`、`tests/recordingFilter.test.ts` | `.ts` 后缀刻意不支持；录制中文件不能误判为可合并 |
| 合并后文件名格式、非法字符清洗 | `src/shared/naming.ts` | `tests/namingAndConfig.test.ts` | 桌面/手机/定时三处共用 `genSessionBaseName`，不要各写一套 |
| FFmpeg 合并参数、进度、磁盘预留、取消、覆盖策略 | `src/main/ffmpeg.ts` | `tests/ffmpegSafety.test.ts`、`tests/ffmpegParsing.test.ts`、`tests/mergeLock.test.ts` | 绝不先 `unlink` 原文件；所有子进程必须能 `cancelMerge`/`cancelAllMerges` 杀掉 |
| 已合并列表缓存、场次记录 | `src/main/mergedFiles.ts` | `tests/mergedFilesCache.test.ts`、`tests/mergedSessions.test.ts` | 合并/删除后要失效缓存（`invalidateCache`） |
| 新增/删除一个配置项 | `src/main/config.ts`（`AppConfig`）、`src/shared/configRules.ts`、界面 `src/renderer/src/pages/SettingsDrawer.tsx` 与 `src/renderer/src/pages/Home.tsx` | `tests/configSanitize.test.ts`、`tests/namingAndConfig.test.ts`；若删改旧字段还需在 `src/shared/configMigrations.ts` 递增 `CURRENT_CONFIG_VERSION` 并同步 `AGENTS.md` | `configVersion` 一改，`AGENTS.md` 第 6 节版本号也要改（否则 `check:docs` 拦截）；删配置不能默默用 `{}` 覆盖损坏文件 |
| 手机端允许远程修改的配置范围 | `src/main/configUtils.ts`（`HTTP_ALLOWED_KEYS`） | `tests/configSanitize.test.ts`、`tests/controlServerAuth.test.ts` | 白名单默认不开放路径、可执行文件、投稿引擎等敏感键；绝不改回 CORS `*` |
| 手机控制面板页面 UI（HTML/脚本）、接口、登录、视频流 | HTML 与脚本改 `src/main/mobilePanel.html` 和 `src/main/mobilePanel.client.js`（组装在 `src/main/mobilePanelHtml.ts`）；接口/登录改 `src/main/controlServer.ts`、`src/main/authUtils.ts` | `tests/controlServerAuth.test.ts`、`tests/authUtils.test.ts`、`tests/rangeParse.test.ts` | 密码只存 scrypt 哈希；界面字符串拼接禁内联事件注入；不能重新依赖 URL 传 token |
| 自动清理规则 | `src/main/cleanup.ts` | `tests/cleanupTargets.test.ts` | 默认关闭（仅 `autoCleanEnabled === true` 跑）、必须移回收站而非永久删、合并/录制中绝不删 |
| 定时自动合并策略 | `src/main/autoMerge.ts`、`src/shared/postMergePlan.ts` | `tests/autoMergeBothFolders.test.ts`、`tests/configMigrationsAndPlan.test.ts` | 只合并昨天的场次；定时任务绝不自动关 App |
| 桌面合并任务构建/结果汇总纯逻辑 | `src/renderer/src/utils/mergeTasks.ts` | `tests/modularDecomposition.test.ts` | 纯函数不弹 message，warnings 由返回值交调用方展示 |
| 桌面主页面交互、表格、设置抽屉、各弹窗 | `src/renderer/src/pages/Home.tsx`、`src/renderer/src/pages/SettingsDrawer.tsx`、`src/renderer/src/components/` | `tests/uxLogic.test.ts` + `npm run check:all`（含 strict web 检查） | Hook 依赖数组写全；清理/重名覆盖要有用户确认；进行中操作要防重复点击锁 |
| 系统信息/诊断或文件服务 IPC | `src/main/ipc/systemInfoIpc.ts` / `src/main/ipc/fileServerIpc.ts` + 同样三处同步 | `tests/modularDecomposition.test.ts` | 通过 deps 注入窗口引用，不在 IPC 模块里直接摸全局窗口 |
| 其他新增或修改 IPC 接口 | **三处同步**：主进程 handler `src/main/index.ts`、桥方法 `src/preload/index.ts`、类型 `src/renderer/src/env.d.ts` | `tests/invokeApi.test.ts`、`tests/securityBoundaries.test.ts` | 不暴露原始 `ipcRenderer`/事件对象；文件删除/打开类 handler 必须校验路径与后缀白名单 |
| CDP 浏览器启动、端口、旧标签回收 | `src/main/biliUploader/browser.ts`、`src/main/biliUploader/cdp.ts`、`src/main/biliUploader/browserState.ts` | `tests/cdpAndUploaderP1.test.ts`、`tests/biliUploaderDriver.test.ts`、`tests/browserStateAndPack.test.ts` | WS 只允许 `ws://127.0.0.1`；绝不清整个 B 站 origin 的存储（会抹掉保留标签数据） |
| CDP 页面探针 / 选择器 / 可见范围 / 画布出图判定 | `src/main/biliUploader/pageAgentSource.js` | `tests/domSnapshotReplay.test.ts`、`tests/biliUploaderCoverProbe.test.ts`（需先 `npm run build` 让 `?raw` 更新，或直接跑 Vitest 已实时读源码） | **禁止出现反引号、 `setTimeout`、`await`、`new Promise`**（探针必须纯同步）；改真实选择器时在 `tests/fixtures/dom/` 补真实脱敏快照 |
| CDP 视频注入、封面 input、句柄释放 | `src/main/biliUploader/driver.ts` | `tests/biliUploaderDriver.test.ts`、`tests/biliUploaderCoverProbe.test.ts` | 视频只走真 file chooser（严禁给主视频 input 伪造 `input/change`，会重复入队卡片） |
| CDP 标题解析、封面流程、提交信号、批量防串稿 | `src/main/biliUploader/uploader.ts`、`src/main/biliUploader/frame.ts`、`src/main/biliUploader/index.ts` | `tests/biliUploaderTitle.test.ts`、`tests/biliUploaderAgent.test.ts`、`tests/biliUploaderCoverProbe.test.ts` | 封面老方案优先；点完成前硬核对两块画布出图；未拿到正信号不点第二次 |
| **扩展按钮文案、CSS 选择器、超时时间**（B站改版首选） | `bilibili-extension/src/content/config.js` | 改完必须执行 `npm run build:extension` + 扩展相关测试（见下）；浏览器端重新加载扩展才生效 | 不要改完 `src/` 忘了重建 `bilibili-extension/dist/content.js`（`npm test` 的 `check:extension` 会拦截） |
| 扩展批量流程、下载、防串稿、草稿模式、完成信号 | `bilibili-extension/src/content/flow.js`、`bilibili-extension/src/content/index.js`、`bilibili-extension/src/content/core/download.js` | `tests/extensionFlowSummary.test.ts`、`tests/extensionAutoGuard.test.ts` | `batchUpload` 必须返回真实统计；仅全成功且非草稿模式才发完成信号（草稿模式只填表不发 done 也安全，不要改坏判定） |
| 扩展表单/可见范围/封面/提交步骤 | `bilibili-extension/src/content/steps/form.js`、`bilibili-extension/src/content/steps/cover.js`、`bilibili-extension/src/content/steps/submit.js`、`bilibili-extension/src/content/core/webcodecsFrame.js` | `tests/extensionModules.test.ts` + `npm run check:all` | 失败必须抛错不能吞；封面 input 排除贴纸工具栏 |
| 扩展注入面板 UI / 样式 | `bilibili-extension/src/content/ui/panel.js`、`bilibili-extension/content.css` | 改完执行 `npm run build:extension` 并检查面板版本标记 `BUILD_TAG`（顺手递增如 `v9`） | `panel.js` 同时是扩展版本标记唯一可见处，改了扩展代码建议同步升 `BUILD_TAG` 方便确认浏览器已重载 |
| 扩展存储、错误报告脱敏 | `bilibili-extension/src/content/core/storage.js`、`bilibili-extension/src/content/core/errorReport.js` | `tests/extensionModules.test.ts` | 配置与报告存 `chrome.storage.local`，URL 记录去 query 防泄露 token |
| 扩展权限与入口清单 | `bilibili-extension/manifest.json` | `tests/extensionModules.test.ts`（内含权限最小化断言） | 不加回 `activeTab`；`host_permissions` 只保留 `http://127.0.0.1/*` |
| 内置录播页、托管子进程、监控室、视频预览 | `src/main/recordingService.ts`、`src/renderer/src/components/RecordingConsoleView.tsx`、`src/renderer/src/components/recording/`、`src/renderer/src/components/MonitorWallWindow.tsx`、`recording-console/server.js` | `tests/recordingService.test.ts`、`tests/recorderEngine.test.ts`、`tests/monitorWallLayout.test.ts`、`tests/recordingApiPure.test.ts`、`npm run test:recording`、`npm run test:engine` | 只监听回环随机端口；前端是原生 React（不要退回 iframe / `?embed=1` / `public/`）；退出不结束后台录制引擎 |
| 安装包包含哪些文件、打包脚本 | `electron-builder.yml`、打包脚本 `scripts/install-local.mjs` | `npm run check:all -- --pack`（会连跑 NSIS 打包与 `verify:pack`） | `electron-builder.yml` 是正向白名单，别改回全收；图标走 `resources/` 不能删白名单 |
| 质量门禁、测试入口（纯本地门禁，无云端 CI） | `scripts/check-all.mjs`、`scripts/check-docs.mjs`、`scripts/check-boundaries.mjs`、`vitest.config.ts`、`scripts/run-vitest.mjs` | `tests/aiTooling.test.ts` + `npm run check:all` | 不要往单测里写嵌套调用全套 Vitest 的代码（会无限递归）；所有门禁本地完成，不依赖也不主动 `git push` |

---

## 4. 环境、排障与实用命令速记

- **支持 MCP 的 AI 可直接接本仓库工具**：仓库自带 MCP 配置（见根目录 `.mcp.json` 文件，启动命令 `npm run mcp:server`），接入后有 5 个只读/安全工具可用：代码地图查询、指定单测执行、白名单文档读取、CDP 日志与失败截图读取、只读 Chrome 实时 DOM 探针（只发 `Runtime.evaluate` 读取结构，绝不点击或导航）。B站 改版时优先用该只读 DOM 工具看现场，不要盲猜选择器。
- **一键自检**：`npm run check:all`（18 秒左右出 6 项结果，失败项自动打印关键错误行；`--json` 输出结构化 JSON；`--pack` 加打包与安装包校验）。
- **单跑某组测试**：`npm run test:unit -- tests/ffmpegSafety.test.ts`（内部已走 `scripts/run-vitest.mjs` 包装，盘符大小写不会崩）。
- **发版与日志（纯本地）**：用 `npm run change -- 修复 "..."` 写更新日志；`npm run release` 只在本地完成版本递增、门禁、归档、commit 与 tag（默认不上传，只有用户明确要求才加 `-- --push`）；`npm run update:local` 本机静默覆盖升级。**日常优化改完代码只在本地 commit，绝不主动 `git push`。**
- **日志与现场文件在哪**：
  - 安装版用户数据目录：`%APPDATA%\video-merger\`（配置文件 `config.json`、密码哈希存这里、CDP 日志 `bili-cdp.log`、失败截图 `bili-cdp-logs/*.jpg`）。
  - 开发模式用户数据目录：`项目目录/user-data/`（不要误删用户正在用的安装版 `AppData` 配置）。
  - 主进程运行日志：`userData/logs/app-YYYY-MM-DD.log`（同一天按 5MB 轮转为 `.1/.2`，保留 7 天，写入前已脱敏）；`npm run logs:app` 看尾部。入口 `src/main/appLogger.ts`（`index.ts` 启动时 `installMainLogger` + `installConsoleBridge`，`before-quit` 调 `flushAppLogs`，录播子进程输出经 `appendAppLog` 写入，`tests/appLogger.test.ts` 覆盖）。
  - 扩展自身错误报告：存在浏览器扩展 `chrome.storage.local` 里（面板「复制错误包」按钮可导出 Markdown）。
- **外部目录清理**：仓库外如有历史大扫除备份目录，不属于项目代码，不参与构建与测试。
