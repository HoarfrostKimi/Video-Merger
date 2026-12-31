# 录播后端整合后的大规模优化方案

> 文档版本：v1.0（2026-12-31）
> 适用仓库：`D:\qoder\视频合并app`（Electron 33 + React 18 + TS + 内置无头录制引擎 `recorder-engine/`）
> 前提：当前已完成后端整合——录制核心整包拷入 `recorder-engine/vendor/recorder-core/`，支持 `ffmpeg / bililive(BililiveRecorder.Cli) / mesio` 三种下载器与 B站/抖音/虎牙/斗鱼/小红书/TikTok 六个平台；`recording-console` 仍是 UI 与媒体服务，`recorder-engine` 是常驻录制 daemon；旧 biliLive-tools 已完全脱离（不再读取其配置，无外部依赖）。
> 约束（必须遵守）：个人自用、纯本地优先、**调试优先**（默认 `npm run dev` 出 debug，不主动打包/升级安装版）；GPL/LGPL vendor 源码与专用引擎二进制不得对外分发；改动需同步 `CHANGELOG.md`、`CODEMAP.md`、`AGENTS.md` 并过 `npm run check:all`（不跑 `--pack`）。

---

## 1. 现状基线与调用路径

### 1.1 进程与数据流

```text
┌────────────────────────────── Electron App ──────────────────────────────┐
│ renderer（录播页 / 监控室窗口 / 视频回放 / 弹幕条）                          │
│    │ window.api（preload contextBridge）                                  │
│    ▼ IPC：recording:api / recording:getStatus / recording:retry / config  │
│ main（index.ts / recordingService.ts / recorderMigration.ts / config.ts）  │
│    │ 写 config.json（唯一写者）；确保 daemon；写 console 运行时配置          │
│    ├──────────────► 常驻 recorder-engine daemon（detached，随机端口+token）│
│    │                    │ 检查循环 → 平台解析 → 下载器(ffmpeg/CLI/mesio)    │
│    │                    └─ 写 recordings / history.jsonl / state.json / logs
│    └──────────────► recording-console（子进程，随机端口，/api + /media）     │
│                         │ blt.js（HTTP 客户端）→ recorder-engine            │
│                         └─ 录像库扫描 / 转封装 MP4 / HLS / 缩略图 / gzip     │
└──────────────────────────────────────────────────────────────────────────┘
外部：旧 biliLive-tools（18010，待退役）、lan-dashboard（8080，待退役）、blt-watchdog（待退役）
```

### 1.2 关键调用路径（当前实现）

| 路径 | 链路 | 主要开销点 |
|---|---|---|
| A 自动检查/开录 | engine `manager.startCheckLoop()`（每平台定时器）→ 平台 `checkLiveStatusAndRecord` → 平台 API（抖音含负载均衡/页面解析）→ `createDownloader` 起 `ffmpeg` 或 `BililiveRecorder.Cli`/`mesio` → `videoFileCreated/Completed` 事件 → `history.jsonl` / `state.json` / 引擎日志 | 每 20s 一轮多房间 HTTP；每房间独立下载进程；每行 FFmpeg/CLI 输出触发同步日志写盘；状态快照全量同步写 |
| B 房间列表/操作 | React（5s 轮询 `/api/rooms`+`/api/overview`）→ main IPC `recording:api` → console `server.js` → `blt.js` → engine HTTP `/recorder/*` → `manager` | 三层进程/两次 HTTP 编解码；console 每次 `normalizeRoom` 对录制中房间 `readdir+stat` 找分段；`/api/rooms` 2.5s 缓存 |
| C 视频库/回放 | React（8s 轮询 `/api/videos`）→ console → `library.refresh()`（20s 全量扫描 + 120s 历史同步）→ `attachVideoRes` 逐个文件入队探测分辨率（ffprobe，4 并发）→ 点击播放触发 `media.probe`/`enqueueRemux`（2 并发 ffmpeg）→ 缓存 MP4 | 每 20s 全目录 walk+stat；每次 `/api/videos` 最多 400 场次 × 每文件分辨率探测；历史 2 分钟拉 34 房间 ×≤3 页 ×200 条；重转封装占 CPU/磁盘 |
| D 直播预览/跟录 | 直播：`/api/rooms/:id/stream` → engine `getStreamUrl` → 平台解析 → 前端 mpegts.js 直连 FLV；失败兜底 console `startHls`（ffmpeg）→ HLS；跟录：`/api/videos/:id/follow` → ffmpeg 管道生 HLS | HLS 每路一个 ffmpeg（上限 12 路，90s 空闲回收）；直播地址过期即断；前端 keepAlive 定时器 |
| E 监控室 | `MonitorWallWindow` 独立窗口 5s 轮询 `/api/rooms` + 8s 状态探活；`MonitorDanmakuStrip` → main `live-danmaku:sync`（IPC）→ `LiveDanmakuHub` 每房间一条抖音 WS（心跳/看门狗/重连） | 与主窗口重复轮询 `/api/rooms`；多个弹幕窗口共享同一 Hub 但订阅集合每次全量同步；每个房间一条长连接 |
| F 启动/配置 | `index.ts`：`loadConfig()` → `migrateLegacyRecorderOnStartup()`（读旧 `%APPDATA%\biliLive-tools\appConfig.json`）→ `startRecordingConsole()` → `ensureRecorderEngine()`（读 `daemon.json`→probe→必要时 spawn detached）→ 写 console 运行时配置 → fork console；engine 用 `fs.watchFile(1.5s)` 轮询 `config.json` 热加载 | 启动时两次同步读盘/备份；engine 周期 stat 配置；token/cookie 明文落盘（userData/config.json / daemon.json） |
| G 合并/投稿（间接） | `src/main/scan.ts`/`mergedFiles.ts`/`cleanup.ts`/`ffmpeg.ts` 直接读写录制输出目录与合并产物；`douyinDanmaku.ts`/`bilibiliDanmaku.ts` 依赖直播信息 | 录制文件命名规则与 `library.js`/`scan.ts` 文件名解析强耦合；合并与录制同时使用 ffmpeg/磁盘 IO 竞争 |

### 1.3 间接使用录制能力的模块清单

| 层 | 模块/文件 | 使用方式 | 风险/优化关注 |
|---|---|---|---|
| 主进程 | `src/main/index.ts` | 启动迁移、拉起 console/engine、IPC、退出只停 console | 引擎生死只绑定 App 启动；异常退出/升级时录制中断与孤儿进程 |
| 主进程 | `src/main/recordingService.ts` | 引擎 daemon 发现/拉起/更新重启；console 生命周期；IPC 代理 | 无运行时监督与崩溃自愈；`/shutdown` 会结束当前录制；`entryMtimeMs` 判定脆弱 |
| 主进程 | `src/main/recorderMigration.ts` | 首次导入旧 blt 配置/房间 | 旧组件退役后残留逻辑；cookie 明文备份 |
| 主进程 | `src/main/config.ts` `configUtils.ts` `shared/recorderConfig.ts` | 读写 `recorder` 配置块、脱敏、校验 | 与 engine `config.js`/`resolve.js` 默认值和校验重复；cookie 明文 |
| 主进程 | `src/main/appLogger.ts` `diagnosticsStore.ts`/`ipc/diagnosticsIpc.ts` | 记录 console 日志、健康报告 | **未采集 engine daemon 日志与指标**，故障排查割裂 |
| 主进程 | `src/main/douyinDanmaku.ts` `bilibiliDanmaku.ts` `ipc/liveDanmakuIpc.ts` | 监控室真实弹幕（依赖房间 `liveInfo.liveId`） | 每房间长连接/重连/heartbeat；多窗口同步；与录制主链路竞争主进程事件循环 |
| 主进程 | `src/main/ffmpeg.ts`、`scan.ts`、`mergedFiles.ts`、`cleanup.ts` | 共享 FFmpeg 路径、扫描/合并/清理录制产物 | 与录制/转封装/预览争抢 CPU 与磁盘；文件名解析耦合 |
| 主进程 | `src/preload/index.ts` | 暴露录播 IPC（含状态/重试/代理/配置） | API 面窄但状态字段名仍带 `bltOnline` 历史命名 |
| 控制台 | `recording-console/server.js` | 房间/视频/预览/转封装 HTTP 服务、后台 20s 扫描循环 | `/api/videos` 附分辨率探测、进度读盘、多次请求放大 |
| 控制台 | `recording-console/src/blt.js` | 兼容 biliLive-tools 子集的本地 HTTP 客户端 | 历史命名/协议中间层；与 engine 接口重复建模 |
| 控制台 | `recording-console/src/library.js` | 目录扫描、场次聚合、历史映射 | 20s 全量扫描；文件名规则强耦合；历史全量拉取 |
| 控制台 | `recording-console/src/media.js` | 探测/转封装/HLS/缩略图/缓存淘汰 | ffmpeg 并发与 CPU/磁盘；probe 缓存；无 ffprobe 回退仅部分实现 |
| 控制台 | `recording-console/src/config.js` `roomMeta.js` | 运行配置、passKey/ffmpeg/ffprobe 回退（仍读旧 blt appConfig）、头像缓存 | 旧 blt 依赖残留；重复头像缓存（engine `extra.avatar`） |
| 控制台 | `recording-console/src/merger.js` `mergerProxy.js` | 合并面板反代/旧合并适配（已基本停用） | 死代码/误导性配置，需清理 |
| 渲染层 | `RecordingConsoleView.tsx`、`recording/RoomsPanel/RoomCard/QuickAddModal/VideosPanel/VideoCard/VideoPreviewPlayer/SettingsPanel/OwnerDirectory/liveStream/livePlayer/useRoomPreview/useVideoPreview/recordingApi/roomsModel/videoLibraryModel` | 录播页全部交互与轮询 | 5s/8s 轮询；多视图重复请求；隐藏时部分仍轮询 |
| 渲染层 | `MonitorWallWindow.tsx`、`MonitorWall/MonitorWallCell/MonitorDanmakuStrip/monitorWallLayout` | 独立监控室窗口与弹幕 | 与主窗口重复轮询；多窗口重复拉同一份数据 |
| 引擎 | `recorder-engine/src/{index,engine,config,resolve,store,history,server}.js` | daemon 入口/管理/配置/存储/历史/HTTP | 同步 I/O、全量状态写、日志风暴、单进程无隔离、无指标 |
| 引擎 | `recorder-engine/vendor/recorder-core/**`、`resources/bin/*.exe` | 上游录制后端与专用引擎 | GPL/LGPL（仅自用）；Node 20 兼容补丁（undici 6 别名）；CLI 自身日志写资源目录 |
| 外部残留 | `D:\qoder\biliLive-tools\lan-dashboard`、`blt-watchdog`、已安装旧 biliLive-tools、Windows 自启项 | 旧 8080 面板/看门狗/旧 18010 录制 | 与内置引擎并发导致双录/抢目录；需退役清单 |

### 1.4 当前可量化基线（已确认）

| 项 | 当前值（来源） | 备注 |
|---|---|---|
| 房间规模 | 34 间（抖音 31 / B站 2 / 虎牙 1），自动监控 16 间 | 旧配置迁移而来 |
| 检查循环 | 全局 `checkInterval=20s`，`maxThreadCount=6`，`waitTime=500ms` | 引擎 `recorder-engine/src/config.js`、旧配置 |
| UI 轮询 | 录播页 `/api/rooms` 5s、`/api/overview` 5s；状态探活 8s；视频页 8s；监控室 5s + 状态探活 | `RecordingConsoleView.tsx:81/265`、`MonitorWallWindow.tsx:80`、`VideosPanel.tsx:112` |
| 后台扫描 | 录像库 20s（`scanIntervalMs`），历史 120s（`historyIntervalMs`），房间列表缓存 2.5s | `recording-console/src/config.js:38-39`、`server.js:360,451` |
| 引擎持久化 | 状态快照 debounce 0.8s、录制进度 2.5s 触发；日志逐行同步 append | `engine.js:256,322,324`、`index.js:69` |
| 引擎配置热加载 | `fs.watchFile` 1.5s 轮询 | `recorder-engine/src/engine.js` `watchAppConfig` |
| 媒体并发 | 转封装 2 并发（30 分钟超时）；HLS 最多 12 路，空闲 90s 回收；分辨率探测 4 并发/队列 600 | `media.js:52,262,758,948`、`server.js:190` |
| 缓存上限 | 转封装 MP4 缓存 20GB（LRU 按最久未用淘汰） | `recording-console/src/config.js:44` |
| 体积 | `recorder-engine/build/recorder-engine.cjs` 7.3MB；`resources/bin` 59MB（CLI 52.7MB + mesio 8.8MB） | 构建实测 |
| 运行时依赖 | console 零 npm 依赖；engine 单文件自包含（esbuild 打包 vendor + 第三方） | 打包简化 |
| 待采集 | 各进程 RSS/CPU、事件循环延迟、磁盘读写 MB/h、`/api/*` p50/p95、扫描耗时、录制起流时延、崩溃恢复时间 | Phase 0 补齐基线脚本 |

---

## 2. 优化目标与非目标

### 2.1 目标（可度量）

| 编号 | 目标 | 量化指标（目标值） |
|---|---|---|
| G1 | 录制稳定性优先 | 24h 长稳 0 丢录制、0 零字节文件；引擎崩溃后自动恢复 < 10s；录制期间磁盘写满前有预警/优雅停录 |
| G2 | 消除阻塞式 I/O | 引擎事件循环延迟 p99 < 50ms；录制中不再有逐行同步日志/高频全量状态写盘 |
| G3 | 降低常驻资源 | 空闲 CPU < 1%；引擎 daemon RSS 空闲 < 120MB、5 路录制 < 220MB；录像库静默时磁盘读接近 0 |
| G4 | 降低前端/接口负载 | 页面轮询请求量下降 ≥ 70%；`/api/rooms` p95 < 150ms、`/api/videos` p95 < 400ms；多窗口不重复全量拉取 |
| G5 | 数据层可扩展 | 历史/状态/录像索引读写为增量；历史启动加载时间与文件数线性增长可控、支持归档压缩；20k 条记录查询 p95 < 100ms |
| G6 | 解耦与可维护 | 录制核心与 UI/主进程通过明确契约解耦；单一配置 schema/类型来源；旧 blt 兼容层、lan-dashboard/blt-watchdog 等残留清理完成；check:all 持续全绿 |
| G7 | 可观测 | 引擎日志/指标进入每日诊断报告；关键 KPI 可一键采集；故障报告能定位到引擎/房间/平台 |

### 2.2 非目标（本轮不做，避免扩大范围）

- 不恢复弹幕 XML/封面/转 MP4/通知/webhook 等最初已要求移除的附加录制产物（仅保留源码能力，如需开启单独立项）。
- 不升级 Electron 主版本（Node 20→22 的 Electron 42 升级收益另评估；当前用 undici 6 别名兼容）。
- 不重写上游 vendor 录制核心算法（除非修 Windows 兼容/稳定性 bug 并做补丁记录）。
- 不对外分发（GPL/LGPL 约束下仅个人使用），不做云端/多机部署。
- 不在未获用户明确同意前打包安装版/升级安装版（调试优先）。

---

## 3. 问题清单与优化点

> 优先级：**P0** = 可能丢录制/卡死/无法自愈/污染安装目录，应最先修；**P1** = 明显性能/资源/数据扩展问题；**P2** = 架构解耦、长期维护与体验优化。

### 3.1 P0/P1 问题总表

| 编号 | 优先级 | 问题与证据 | 影响 | 优化方向 |
|---|---|---|---|---|
| O-01 | P0 | **引擎日志逐行同步写盘**：`recorder-engine/src/index.js:67-75` 所有级别 `appendFileSync`；`engine.js:324` 将 `RecorderDebugLog`（FFmpeg/CLI 的每个 stderr 输出块，非按行）全部写入；无保留期清理，仅单文件 5MB 轮转 `.1` | 录制房间多时引擎单线程频繁阻塞，延迟检查/停止/HTTP 响应；长期磁盘膨胀 | 异步缓冲日志队列（按大小/时间 flush）、debug 级别默认关闭或采样、轮转保留 7–14 天并清理旧文件；直接写入 app 统一诊断目录/脱敏规则 |
| O-02 | P0 | **引擎 crash 无监督自愈、可能留孤儿录制进程**：`recordingService.ts` 仅启动时 `ensureRecorderEngine`；运行中只由 UI 探活，无自动重启；强杀 daemon 时其子进程（ffmpeg/CLI）可能继续写文件；`shutdown` 会主动停录 | 引擎崩溃后自动监控停止，需点“重启录播服务”；孤儿进程写文件/占带宽；恢复前漏录 | 主进程加引擎监督器（心跳/进程退出事件 + 指数退避拉起）；Windows 用 Job Object/进程树清理或启动前 stale 进程清理；崩溃恢复标记 interrupted 并通知；`recording:getStatus` 暴露引擎健康与重启计数 |
| O-03 | P0 | **专用引擎日志污染资源目录**：`BililiveRecorder.Cli.exe` 实测即使带 `--disable-log-file true` 也在自身目录生成 `resources/bin/logs/bilirecYYYYMMDD.txt`（且随录制增长）；安装目录卸载/更新时文件残留；只读目录场景可能失败 | 安装目录被写脏、磁盘不可控；卸载/升级体验差 | 启动前核对 CLI 日志机制（试环境变量/参数）；兜底：首次运行把 CLI 复制到 `userData/recorder/bin/<hash>/` 并从可写目录运行；或启动/定时清理 `resources/bin/logs` 并纳入保留策略；记录该行为到文档 |
| O-04 | P1 | **无 ffprobe 时分辨率探测失效且仍依赖旧 blt 路径**：`recording-console/server.js:190` 的 `probeRealResolution` 直接 `execFile(cfg.ffprobePath())`；主进程未传 `ffprobePath`，`config.js` 回退读旧 `biliLive-tools/appConfig.json`；只有 `media.js` 的 `probe` 做了 `ffmpeg -i` 回退 | 卸载旧 biliLive-tools 后分辨率标注全部“检测中/空白”；控制台仍隐式依赖旧软件配置 | 抽出统一 probe 工具（ffprobe 可选 → ffmpeg 回退），分辨率探测与 `media.probe` 共用；移除 `config.js` 对旧 blt appConfig 的回退（迁移期后可配置兼容开关） |
| O-05 | P1 | **状态快照高频全量同步写**：`engine.js:256,322` 进度每 2.5s 触发 `buildSnapshot()` + `store.js:87` 同步 `writeFileSync`+`renameSync`（含全部 34 房间 liveInfo/recordHandle） | 录制中持续磁盘写/事件循环抖动；SSD 写入放大；多房间时 JSON 序列化耗时 | 状态仅在状态迁移/开始停止/完成时落盘；进度改为低频心跳（30–60s）或仅内存 + 按需查询；快照拆分/差分或只存必要字段；写盘异步队列 |
| O-06 | P1 | **历史与录像库扩展性差**：`history.js` 启动全量逐行回放 JSONL 到内存、无压缩归档；`queryRecordsByRoomAndPlatform` 每次遍历全部记录（O(N)）；`library.js:314-365` 每 120s 对每个房间最多 3 页×200 条 HTTP 拉取重建 Map（34 房间最高 102 请求/轮，约 7 万/天） | 长期运行后启动慢、内存涨、历史刷新造成 CPU/GC/网络开销；查询随历史线性变慢 | history 改为按房间索引（Map<room, records[]> 或 SQLite/LevelDB 轻量索引）；增量查询 `sinceId/sinceTime`；JSONL 按月归档压缩 + 启动懒加载；`library` 历史刷新只取变更（或 engine 提供轻量 `history?since`）；`/record-history/list` 分页不再扫描全表 |
| O-07 | P1 | **录像库每 20s 全量扫描根目录**：`library.js refresh()`/`scanOnce` 递归遍历 `recordRoots` 并对每个视频文件 `stat`（并发 16），与扫描结果是否变化无关；`/api/videos` 请求还触发 `attachVideoRes` 对列表所有文件入队分辨率探测（`server.js:216-250`） | 大录像库时持续磁盘 IO/CPU，与录制写入/预览转封装竞争；移动端/弱机体验差 | 引入增量索引：`fs.watch` 监听 + 目录 mtime/hash 缓存 + 启动加载持久化索引；静默时降低扫描频率（如 20s→60s，有录制时 5–10s）；把分辨率/时长等元数据入库，列表只读索引不再即时探测 |
| O-08 | P1 | **前端多窗口重复轮询与全量渲染**：录播页 5s 拉 `/api/rooms`+`/api/overview`，状态另 8s 探活（`RecordingConsoleView.tsx:81,265`）；监控室独立窗口 5s 再拉同一份 `/api/rooms`+状态（`MonitorWallWindow.tsx:80`）；视频页 8s 拉 `/api/videos`；每次 `/api/rooms` 服务端对录制中房间 `readdir+stat` 统计分段（`server.js resolveRealSegments`） | 多窗口时请求数成倍；后端重复序列化 34 房间；每 5s 磁盘 readdir；主进程/渲染层唤醒耗电 | 由 main 或 console 提供单一事件流（SSE/WS）推送房间/状态变更/录制进度；窗口只订阅自身可见数据；隐藏/最小化暂停；合并 `/api/rooms` 与 `/api/overview`、去掉独立 8s 状态探活；缓存分段列表由引擎事件更新而非轮询 readdir |
| O-09 | P1 | **引擎配置/房间配置三处重复建模**：`src/shared/recorderConfig.ts`、`recorder-engine/src/config.js`、`recorder-engine/src/resolve.js` 各自维护默认值/平台字段/校验；旧 `recording-console/src/config.js` 仍读旧 blt appConfig 作为回退；`roomMeta` 与 engine `extra.avatar` 重复缓存 | 字段漂移风险（如默认引擎/新平台/校验范围不一致），改一次要改多处；排障需确认哪份生效 | 建立单一 schema（JSON Schema 或共享 TS 类型生成 JS 校验/defaults）作为唯一来源；engine 只消费已校验配置 + 运行时防御；删除旧 blt 回退分支与重复 roomMeta |
| O-10 | P1 | **错误检查无退避**：检查失败（网络/风控/平台变更）时仍每 20s 对所有房间重复请求；平台 API 返回错误只标 `check-error`；`manager` 的立即重试仅针对录制中断，缺少房间级错误退避/熔断 | 校园网波动或平台限流时放大无效请求、日志噪音、CPU/带宽浪费 | 按房间/平台错误计数指数退避（如失败 3 次退到 60–300s），成功后恢复；平台级熔断（某平台连续失败暂停该平台检查）；错误汇总去重；配置化上限 |
| O-11 | P1 | **配置/密钥与热加载**：`config.json` 保存平台 Cookie 明文；`daemon.json`/console 运行时配置含随机 token；engine 用 `fs.watchFile` 1.5s 永久轮询；主进程保存后无主动通知；`saveConfig` 浅合并整块替换风险 | 本机其他进程可读 Cookie/token；长期唤醒开销；配置保存与引擎热加载存在延迟/竞态 | 敏感字段移入 `userData/recorder/secrets.json`（单独权限/脱敏返回）；配置保存后主进程直接 `POST /reload`（token 鉴权）替代 watchFile 轮询，保留降级轮询；配置 schema 版本化与原子校验 |
| O-12 | P1 | **磁盘与并发录制护栏缺失**：引擎/manager 无并发录制上限（只限检查并发），无磁盘剩余检查，无最小剩余空间/单文件大小限制；HLS 12 路 + 转封装 2 路 + CLI/FFmpeg 录制共享磁盘 | 磁盘写满导致录制文件损坏/全盘异常；多路同时录制资源失控 | 检查启动前磁盘余量（低于阈值拒绝/停止并告警）；可配置最大同时录制数（如 12）与单房间大小上限；低磁盘优雅停录；把磁盘/并发纳入诊断报告与 UI 提示 |
| O-13 | P1 | **升级/重启会中断录制**：`entryMtimeMs` 变化时主进程调用 `/shutdown` 优雅停掉所有录制后再起新引擎；更新/重装只改 mtime 也会触发；旧 daemon 可能与新 App 版本不匹配 | 升级/重新构建调试时正在录的场次被切段；版本判定不精确 | daemon.json 记录构建 hash/版本；升级前检测活跃录制，提示等待或延迟重启；仅在空闲/下播时切换；或支持引擎滚动重启（先启新端口再切流） |
| O-14 | P2 | **进程/协议层多余跳数**：UI→main→console→engine 两次 HTTP + 两次 JSON 序列化；`blt.js` 仍按 biliLive-tools 子集协议（`/recorder/list`、`/record-history/list`）建模；console 自己又维护房间缓存/头像/状态派生 | 代码重复、延迟叠加（本机小但逻辑复杂）、错误传播链长 | 定义 typed internal API（engine ↔ console/main）；console 与 engine 可保持进程隔离但去掉 `blt.js` 兼容命名/无用字段；或把 console 的纯数据查询下沉 engine、console 只保留媒体能力；长期评估合并为单进程多 worker |
| O-15 | P2 | **媒体/转封装/预览资源竞争**：转封装 2 并发、HLS 12 路均可随时与录制抢 CPU/磁盘；`media.js` 中每个会话独立 ffmpeg，无优先级/配额；预览/跟录空闲 90s 回收但多客户端同时拖动会触发重复转封装请求；MP4 缓存 20GB 淘汰策略最简单 LRU | 录制高峰时预览拖慢、磁盘 IO 抖动；缓存清理造成重复转码 | 媒体任务降优先级（Windows 进程优先级/IO 低优先级）；按活跃录制数动态限制 HLS/转封装并发；转封装 job 去重与队列可见化；缓存按空间+时间双阈值；录制写入目录与缓存目录分盘（如可行）；播放器预取/分段请求合并 |
| O-16 | P2 | **录像场次聚合依赖文件名解析**：`library.js parseSessionName` 与 `src/main/scan.ts` 都按固定文件名模板解析；用户改 `nameRule`（如去掉毫秒/调换顺序）会导致场次归并退化（靠时间+标题启发式） | 配置自由度受限、改名/自定义模板易出隐藏 bug | 录制引擎在文件创建时写 sidecar/索引（roomId、platform、liveId、liveStartTime、title、owner、recordStartTime），聚合优先读元数据，文件名解析仅作兼容回退 |
| O-17 | P2 | **可观测性缺口**：engine daemon 日志/状态不进 appLogger/每日诊断报告；无指标接口（RSS/CPU/事件循环延迟/各房间检查耗时/失败率/录制起流时延）；`npm run maintenance:report` 看不到引擎侧根因；测试缺少失败注入/长稳/并发压测 | 出问题只能翻 `userData/recorder/logs`；性能优化无量化基线；回归靠人工 | 引擎加 `/metrics`（或心跳摘要写入 diagnostics）；主进程定时拉取并写每日报告；统一日志/脱敏；补故障注入与合成多房间压测（Node test/vitest，不联网） |
| O-18 | P2 | **旧组件/死代码残留**：`lan-dashboard`（8080）、`blt-watchdog`、旧 biliLive-tools 自启；`recording-console/src/merger.js`、`mergerProxy.js` 大部分无用；`blt.js`/注释/README/`bltOnline` 命名过期；旧 `dist/*.exe` 可能误用 | 双录/端口占用/误导维护；安装包冗余 | 出退役清单（停自启、停看门狗、停 lan-dashboard、备份旧 app.db/config 后归档）；清理死代码/旧字段（保留兼容别名一个版本）；文档统一“内置录制引擎”口径 |
| O-19 | P1 | **安全边界缺口**：engine HTTP 只校验 token，不校验 Host/Origin；`/` 健康接口无鉴权泄露房间/录制计数；daemon.json、console 配置含 token；Cookie 明文；日志脱敏规则有限（URL/query 中的 token/room 参数） | 本机其他网页/程序探测或 CSRF 风险（低但存在）；敏感信息泄漏到日志/备份 | 引擎也做 Host 校验、限制仅本地回环；健康接口最小化；token 通过环境/受保护文件传递（或 Windows ACL 限制 userData）；cookie 入 secrets 且日志/诊断统一脱敏；补充安全单测 |
| O-20 | P1 | **GPL/LGPL 合规与 vendor 升级维护**：vendor 源码 GPL-3.0/LGPL3，专用引擎/其他二进制各有许可；上游仓库已废弃，当前源码来自 fork；第三方依赖仅通过 esbuild 别名兼容 Node 20（undici 6） | 对外分发存在许可冲突；上游修复无法自动跟进；升级依赖可能破坏 Node 20 兼容/打包 | 明确仅自用；在 `recorder-engine/vendor/` 保留 LICENSE/NOTICE 与来源 commit；建立补丁记录（如 FFmpeg stop、B 站 UA、undici 别名）；新增/升级依赖先跑 Electron Node 20 冒烟；评估 Electron 升级以摆脱旧 Node 约束 |

### 3.2 关键瓶颈说明（按影响排序）

#### 3.2.1 引擎事件循环阻塞（P0）

- 证据链：`FFmpegDownloader` 对 ffmpeg stderr 每一行 emit `DebugLog`；`BililiveDownloader` 对 CLI 输出每个 chunk emit `DebugLog`；`engine.js:324` 全量转发给 `log()`；`index.js:69` 同步 `appendFileSync`。同时 `scheduleState` 在进度回调中每 2.5s 触发全量快照同步写入。
- 量化估算：单路 ffmpeg 每秒约数行 stderr（含 progress 行），CLI 输出为 chunk 级别；10 路并发时每秒数十次同步写 + 每次全量 JSON 序列化/写临时文件/rename。同步调用会直接暂停同进程内的 HTTP 响应、检查循环、停止指令和事件处理。
- 优化验证指标：引擎事件循环延迟（`monitorEventLoopDelay`）p99；同步写次数（检测 `appendFileSync`/`writeFileSync` 调用为 0 或仅退出时）；录制中 `POST /recorder/:id/stop` 响应 p95；日志磁盘写 MB/h。

#### 3.2.2 录像库全量扫描 + 分辨率探测（P1）

- 证据：`library.js` 每 20s `scanOnce` 全遍历 + `statFilesConcurrent`；`/api/videos` 每次调用 `attachVideoRes` → 每文件 `probeRealResolution` 入队；`server.js:190` 只有 ffprobe；`server.js:757` 注释明确请求路径仍在 `library.refresh`（有缓存但强制/过期会扫）。
- 优化路径：持久化索引（文件路径/大小/mtime/分辨率/时长/liveId/场次 id）落 `userData/recorder/library-index.json` 或 SQLite；启动加载索引，之后仅增量刷新变化目录；分辨率探测移到录制完成/扫描发现新文件时后台做（低优先级队列），列表只读索引；scan 间隔自适应：有活跃录制 5–10s，静默 60s；取消/回收过期条目。
- 指标：静默 10 分钟磁盘读请求数、20s 窗口 CPU、`/api/videos` p95、首次打开列表耗时、ffprobe 进程创建次数。

#### 3.2.3 历史同步放大（P1）

- 证据：`library.js:320-360` 对每个房间 `page=1..3` × `pageSize=200` 拉取；engine `history.js:140-160` 每次全量遍历 Map；34 房间 × 3 页 × 每 120s。
- 优化：engine 提供 `since`/`changedSince` 增量接口，或由 engine 直接产出场次索引给 console；后台只在录制文件创建/完成事件后推送增量；`/record-history/list` 按房间分桶，分页只取桶内切片；历史按月归档，启动只加载近 30–90 天热数据，冷数据按需读取。
- 指标：历史同步请求数/2min、单次刷新 CPU 时间、`/record-history/list` p95、引擎启动耗时与内存随 10k/50k 记录变化。

#### 3.2.4 多窗口轮询（P1/P2）

- 证据见 O-08。建议先做低风险改造：合并状态接口、隐藏时全停（含 8s `refreshStatus`）、监控室与主窗口经 main 共享同一份缓存（main 侧缓存 2–3s 或订阅推送）；再引入 SSE/WS 事件流（录制状态、进度 1s 限流、房间列表、历史完成事件）。
- 指标：同一时刻两个窗口打开时，1 分钟内 console 请求数与引擎请求数；渲染进程 CPU；房间状态更新延迟（从引擎事件到 UI 可见 < 2s）。

#### 3.2.5 专用引擎日志目录与安装权限（P0）

- 证据：实测 `BililiveRecorder.Cli.exe downloader ... --disable-log-file true` 仍写 `resources/bin/logs/bilirecYYYYMMDD.txt`；`--disable-log-file=true` 同样写；上游 biliLive-tools 原目录也有 `resources/bin/logs`。安装版 `resources` 位于 `%LOCALAPPDATA%\Programs\video-merger\resources\app.asar.unpacked\resources\bin`（当前用户可写，但属于安装目录，卸载/升级会处理和产生脏文件）。
- 方案：优先测试 CLI 是否支持环境变量/工作目录重定向；不支持则主进程首次启动时把 CLI 复制到 `userData/recorder/bin/<bundleHash>/` 并从该处启动（52MB 一次复制，升级哈希变化再复制并清理旧目录）；或启动前/定时把 `resources/bin/logs` 迁移到 `userData/recorder/logs/providers/` 并按 14 天清理。同时把该目录加入清理与诊断打包排除清单。

### 3.3 重复/低效逻辑清单（去重目标）

| 重复点 | 位置 | 收敛方案 |
|---|---|---|
| 配置默认值/平台字段/校验 | `src/shared/recorderConfig.ts`、`recorder-engine/src/config.js`、`recorder-engine/src/resolve.js` | 单一 schema（TS 类型 + 校验器/默认值 + 枚举）生成或共享；engine 侧只保留运行时归一化兜底 |
| 房间客户端视图转换 | `engine.js clientRecorder`、`recording-console/server.js normalizeRoom`、`blt.js` 字段转换、`library.js` 解析 | 统一 DTO（RoomView/SessionView/HistoryRecord），由 engine 提供稳定结构；console 不再兼容旧 blt 字段 |
| 历史记录两套模型 | engine `history.js`（JSONL）与 console `library.historyMap` | engine 返回 session 级索引或共享只读历史存储；console 不再分页拉取重建 |
| 头像/元信息缓存 | engine `rooms.json extra.avatar`、console `roomMeta.json`、前端 localStorage 布局 | 以 engine/rooms.json 为主，console 只读；roomMeta 渐进废弃 |
| 文件名解析 | `library.js parseSessionName` 与 `src/main/scan.ts parseFileName` | 抽取共享纯函数包（或引擎元数据 sidecar），统一格式支持与测试 |
| 旧 blt 兼容 | `blt.js` 命名/注释、`config.js` 回退读 blt appConfig/passKey、`merger.js/mergerProxy.js`、`bltOnline` 字段 | 迁移期后移除旧回退；`bltOnline` 更名 `engineOnline`（保留 UI 兼容映射一版）；删除死代码 |
| 媒体探测 | `server.js probeRealResolution`（仅 ffprobe）与 `media.js probe`（含 ffmpeg 回退） | 抽 `probe.js` 单一实现：ffprobe 优先、ffmpeg 回退、缓存策略统一 |

### 3.4 模块解耦机会

1. **数据面与控制面分离**：engine 只负责“检查/录制/状态/历史/房间配置”，console 只负责“UI API 聚合/媒体转封装/HLS/缩略图”；目前 console 仍自己维护历史同步、房间缓存、头像与分段 readdir。建议 console 通过 engine 的 JSON API/事件流读数据，不再重复聚合；媒体库索引可由 engine 提供事件、console 建索引。
2. **协议收敛**：把 `blt.js` 的 biliLive-tools 兼容路由替换为明确的内部契约版本（如 `X-Recorder-Api: 2`），DTO 带 `schemaVersion`；`recordingService.ts`/`preload`/renderer 类型与 engine HTTP 路由共用契约文档/单测（契约测试）。
3. **进程模型演进**：短期保留 `main + console + engine` 三进程（隔离媒体崩溃与录制引擎、升级/重启独立）；中期把 console 的纯数据聚合下沉 engine、去掉 `blt.js` 兼容层；长期评估在 engine 内按职责分 worker（录制控制主线程 + 文件索引/压缩 worker），避免单事件循环被重任务拖死。
4. **存储抽象**：`rooms.json/state.json/history.jsonl` 接口化（`RoomStore`/`StateStore`/`HistoryStore`），实现可替换为 SQLite（Electron 33 需 native 模块；若引入需处理 asarUnpack/rebuild）或继续 JSONL+索引；先实现索引/归档而不必引入原生依赖。
5. **前端数据层**：`recordingApi` 增加缓存/失效与事件订阅层，UI 组件只依赖 store；轮询集中到单一 hook/主进程推送。

---

## 4. 分阶段实施计划

> 每个阶段都以“debug 可验证 + 自动化回归”为出口；**阶段内不打包安装版**，直到用户明确要求收口发版。

### Phase 0：基线观测与护栏（建议先做，行为零变更）

| 项目 | 内容 | 涉及文件 | 产出/指标 |
|---|---|---|---|
| 0.1 度量埋点 | engine 增加 `/metrics`（可选无鉴权仅回环？建议带 token）：event loop lag、RSS、活跃录制数、每房间最近检查耗时/错误计数、上次状态写/日志写耗时；或心跳摘要写 `recorder/metrics.json` 供主进程诊断读取 | `recorder-engine/src/{engine,index,server}.js`、`src/main/diagnosticsStore.ts`/`recordingService.ts` | 可采集基线：RSS/CPU/延迟/写盘次数 |
| 0.2 基线脚本 | 新增本地脚本采集：进程 RSS/CPU、`/api/rooms`/`/api/videos` 延迟、扫描耗时、日志/历史/缓存体积、活跃子进程数；输出 markdown/JSON 报告（不联网） | `scripts/`（新脚本）、测试或 `npm run` 入口 | 基线条目入本文档附录/后续对比 |
| 0.3 故障/长稳用例骨架 | 合成多房间（5–10 路本地流）并发录制、引擎 kill 恢复、配置热更新、无 ffprobe 场景、磁盘阈值；先写可失败的框架测试 | `recorder-engine/test/`、`tests/` | 后续每阶段回归可跑 |
| 0.4 退役清单 | 关闭旧 biliLive-tools 自启/watchdog/lan-dashboard；备份旧 app.db/config；确认只用 `npm run dev` 调试 | 运维操作（不进代码） | 无双录/端口冲突 |

**退出标准**：能一键输出基线指标；既有 `check:all` 仍全绿；无业务行为变化。

### Phase 1：P0 稳定性与资源止损（最高优先）

| 编号 | 改造 | 关键文件 | 预期收益 | 验证指标 |
|---|---|---|---|---|
| 1.1 | **异步日志管道**：`log()` 改为内存队列 + 定时/批量 flush（异步 append），debug 默认不落盘或采样（如每房间每 10s 最多 1 条汇总）；日志按天+大小轮转并保留 7–14 天；脱敏规则集中 | `recorder-engine/src/index.js`、`src/main/appLogger.ts`（可选复用脱敏） | 消除引擎同步写阻塞，磁盘可控 | 录制中同步写次数≈0；事件循环延迟 p99<50ms；日志体积有上限 |
| 1.2 | **状态落盘降频**：只在状态迁移/开始/停止/完成时写；进度节流 30–60s 或只写活跃房间最小字段；写盘走异步队列 | `engine.js`、`store.js` | 磁盘写降 >90%，事件循环更稳 | 录制 1h state.json 写次数与字节；延迟 p99 |
| 1.3 | **引擎监督与孤儿清理**：main 增加守护循环（进程退出/心跳超时→退避重启，记录诊断）；引擎启动时清理遗留 ffmpeg/Bililive 子进程（按 pid/命名或 Job Object）；`recording:getStatus` 返回引擎状态/重启次数/错误 | `src/main/recordingService.ts`、`index.ts`；`recorder-engine/src/index.js` | 崩溃自动恢复；无孤儿进程 | kill engine 后自动恢复时间 <10s；kill 后 5s 内无残留 ffmpeg/CLI；历史 interrupted 正确 |
| 1.4 | **专用引擎日志目录治理**：验证 CLI 日志重定向方案；否则首次运行复制 CLI 到 `userData/recorder/bin/<hash>/` 启动 + 清理 `resources/bin/logs` | `src/main/recordingService.ts`、`scripts`/运行逻辑、文档 | 不写安装资源目录；日志可管理 | 运行后 `resources/bin` 无新文件；升级哈希切换正确 |
| 1.5 | **统一 probe + 去旧依赖**：抽 `probe` 模块（ffprobe 可选/ffmpeg 回退）供 `server.js` 分辨率与 `media.js` 共用；`config.js` 去掉对旧 blt appConfig 的必需依赖（保留显式兼容开关 1 个版本）；主进程始终传递 ffmpegPath | `recording-console/src/{config,media}.js`、`server.js`、`recordingService.ts`、`index.ts` | 卸载旧软件后功能不退化 | 模拟无 ffprobe/无旧 blt 配置：分辨率/回放/录制/历史正常 |
| 1.6 | **磁盘与并发护栏**：录制前检查磁盘余量；低于阈值拒绝/停录并告警；最大同时录制数、单文件大小上限可配；错误写入诊断 | `engine.js`、`resolve.js`/`config.js`、`configUtils.ts`/`recorderConfig.ts`、UI 文案（可选） | 防止磁盘写满全盘损坏 | 模拟低空间/超并发：拒绝/优雅停且日志明确；指标可见 |

**退出标准**：24h 合成多路录制 + 真实房间监控（debug）无阻塞/无丢录/无孤儿；同步 I/O 审计通过；`check:all` 绿。

### Phase 2：P1 性能与数据层

| 编号 | 改造 | 关键文件 | 预期收益 | 验证指标 |
|---|---|---|---|---|
| 2.1 | **历史索引与增量同步**：`history.js` 按房间索引 + `since` 增量查询；JSONL 月度归档/压缩、启动懒加载；`library.refreshHistory` 改用增量或 engine 推送，去掉 3×200 页全量拉取 | `recorder-engine/src/history.js`、`server.js`、`recording-console/src/{blt,library}.js` | 历史刷新请求/CPU 降 80%+；启动/查询可扩展 | 请求数/轮、刷新耗时、10k/50k 记录 p95、启动耗时 |
| 2.2 | **录像库增量索引**：持久化索引（目录 mtime/文件指纹/分辨率/时长/场次/liveId）；`fs.watch` + 自适应周期（活跃 5–10s/静默 60s）；新文件后台低优先级探测并写回索引；`/api/videos` 只读索引 | `library.js`、`media.js`、`server.js`、`config.js` | 静默磁盘 IO 接近 0；列表响应更快 | 扫描 CPU/IO、`/api/videos` p95、ffprobe 创建次数、索引命中率 |
| 2.3 | **前端推送与请求合并**：窗口隐藏全停轮询；合并 `/api/rooms`+`/api/overview`；主窗口/监控室共享 main 缓存；上线 SSE/WS 推送房间/状态/进度（限流 1s/次），轮询退为兜底 | `recording-console/server.js`、`src/main/recordingService.ts`/IPC/preload、`RecordingConsoleView.tsx`、`MonitorWallWindow.tsx`、`VideosPanel.tsx` | UI/接口负载降 70%+；状态延迟降 | 两窗口打开时请求数、渲染 CPU、事件到 UI 时延 |
| 2.4 | **错误退避与检查调度**：房间/平台级指数退避、平台熔断、成功恢复；B 站批量查询、抖音检查间隔/负载均衡参数按状态自适应；检查耗时统计 | `engine.js`（调度/事件）、`recorder-engine/vendor` 必要时补丁（记录补丁） | 弱网/风控下减少无效请求和日志噪音 | 失败场景请求数降幅、检查成功率、CPU/网络 |
| 2.5 | **配置/密钥治理**：cookie 迁移 `secrets.json`、配置保存后主动 `POST /reload` 取代 1.5s watchFile（保留兜底）、运行时配置不落 token 明文（或限制 ACL/环境变量传递）、engine Host/Origin 校验 | `config.ts`、`configUtils.ts`、`recordingService.ts`、`engine.js`、`server.js` | 唤醒开销降、敏感信息收敛、安全边界更清晰 | 配置文件内容审计、热加载延迟 <300ms、安全单测 |

**退出标准**：上述指标达到目标区间；历史/录像库在 5k+ 文件与 10k+ 历史记录下 p95 达标；无回归。

### Phase 3：P2 解耦与架构收敛

| 编号 | 改造 | 说明 | 预期收益 |
|---|---|---|---|
| 3.1 | **契约与 schema 单一来源** | 定义 `RecorderConfig`/RoomView/SessionView/HistoryRecord JSON Schema/TS 类型与校验器；engine 路由加版本号；加契约测试（真实 engine HTTP 与 console 交互） | 消除三处重复配置/字段漂移；改配置一处生效 |
| 3.2 | **移除 blt 兼容层/死代码** | `blt.js` 更名/收窄为 engine client；删除 `merger.js`/`mergerProxy.js` 残留与旧 `bltOnline` 命名（兼容映射一版）；删除 roomMeta 重复缓存；文档统一口径 | 代码量下降、排障路径短 |
| 3.3 | **场次元数据 sidecar/索引** | 录制器文件创建时写元数据（liveId/liveStartTime/title/owner/roomId）到索引；`library.js`/`scan.ts` 优先元数据，文件名解析仅兜底 | 自定义 `nameRule` 不再破坏场次归并；跨目录一致 |
| 3.4 | **媒体/预览资源治理** | 媒体子进程降优先级；按活跃录制数动态调整 HLS/转封装并发；同场次转封装任务去重与进度查询；缓存双阈值；缩略图批量预热 | 录制高峰互不拖累；CPU/IO 更平滑 |
| 3.5 | **弹幕连接治理** | 共享 Hub 订阅聚合/背压/限流；隐藏/无窗口即退订；重连退避与风暴保护；把连接状态纳入诊断 | 主进程更稳；多窗口/多房间弹幕耗电下降 |
| 3.6 | **退役清理** | 确认旧 biliLive-tools、lan-dashboard、blt-watchdog 自启与进程全部退出；删除/归档其配置（保留一次性迁移备份）；清理旧 `dist` 安装包提示；README/ONBOARDING 收口 | 无双录、无端口/配置冲突 |

### Phase 4：长期机制与上游维护

- 建立 vendor 补丁台账：`recorder-engine/vendor/PATCHES.md` 记录来源 commit（Softmoonlit fork 4.3.0）、本地补丁（B 站 UA 131、FFmpeg 停止 `q` + 等待退出、弹幕裁剪、undici 6 别名、Node 20 兼容 banner）。
- 依赖升级门禁：升级任何 vendor/第三方依赖前在 Electron 33 Node 20 下跑 engine smoke + `test:engine`，避免再出现 undici 8 类问题。
- 评估 Electron 升级（33→42，Node 20→22）收益：移除 undici 别名/旧 FFmpeg stop 补丁依赖、更好的性能/安全；作为独立项目评估，不在本次优化内直接做。
- 可观测性常态化：每周/发布前生成本地性能快照（脚本）对比基线；异常时用诊断报告/引擎日志定位。

---

## 5. 预期收益汇总（对比基线，目标值）

| 维度 | 当前痛点 | 优化后目标（估算） |
|---|---|---|
| 引擎事件循环 | 同步日志/状态写导致抖动，无法量化 | p99 延迟 < 50ms；同步写次数 0（除退出 flush） |
| 引擎磁盘写 | 每行日志 + 每 2.5s 全量 state | 日志批量异步有上限；state 写降 >90%（仅状态变化/低频心跳） |
| 录像库扫描 | 每 20s 全量 walk+stat | 静默时扫描 IO≈0；活跃时 5–10s 增量；扫描 CPU 降 70%+ |
| 历史同步 | 102 请求/2min，全表遍历 | 增量/推送，请求降 ≥80%；查询 p95<100ms |
| UI 请求 | 多窗口 5s/8s 轮询叠加 | 事件推送为主，请求降 ≥70%；状态延迟 <2s |
| 稳定性 | 引擎崩溃需手点重启；CLI 日志污染安装目录 | 自动恢复 <10s；无孤儿进程；日志在 userData 可管 |
| 资源 | 未知基线；多进程 + 每录制一个子进程 | 建立基线并设阈值：空闲 CPU<1%、daemon RSS<120MB；并发/磁盘有护栏 |
| 可维护性 | 配置/字段/客户端三处重复、旧 blt 兼容残留 | 单一 schema/契约；死代码与旧组件清理；vendor 补丁可追溯 |
| 安全 | cookie/token 明文、engine 无 Host 校验 | secrets 分离/脱敏、Host/Origin 校验、最小健康接口 |

> 以上为工程目标值，需在 Phase 0 采集真实基线后在实施中校准；不把目标写成“绝对保证”，以验证指标为准。

---

## 6. 验证指标与测试方法

### 6.1 KPI 定义与采集

| KPI | 定义 | 采集方式 |
|---|---|---|
| 引擎事件循环延迟 | p50/p99 `monitorEventLoopDelay` | engine `/metrics` 或定时写 metrics.json |
| 进程内存/句柄 | RSS、句柄数、子进程数（ffmpeg/CLI） | 本地脚本定时采样 `Get-Process`/`tasklist` 对应 pid 树 |
| 同步 I/O 次数 | 录制中 `appendFileSync`/`writeFileSync`（除退出/原子状态切换） | 代码审计 + 日志/计数器 |
| 磁盘写入量 | 引擎日志/state/history 字节/小时；录制文件增长 | 文件大小差分采样 |
| API 延迟 | console `/api/rooms`、`/api/videos`、engine `/recorder/*` p50/p95 | 本地压测脚本（只读接口，避免触发录制） |
| 扫描耗时 | `library.refresh` 单轮耗时、文件数、stat 次数 | console 日志/metrics（新增） |
| 历史刷新 | 请求数/轮、耗时、记录总数 | engine 访问日志/metrics |
| 录制完整性 | 每场文件数、零字节文件数、0 字节/异常中断计数、历史 status=interrupted 数 | 扫描录制目录 + history.jsonl 校验脚本 |
| 恢复时间 | kill engine 到新 daemon 健康可用耗时 | 故障注入测试记录 |
| UI 请求量 | 两窗口开启 60s 内 console/engine 请求数 | console 请求计数/metrics |
| 回归门禁 | `npm run check:all` 全绿；`test:engine` 合成流双引擎通过；Electron Node 20 冒烟 | 本地命令 |

### 6.2 测试矩阵

| 类别 | 用例 | 期望 |
|---|---|---|
| 功能回归 | 现有 `tests/`、`recording-console/test/`、`recorder-engine/test/` | 全绿；debug 手工验证录播页/监控室/回放 |
| 引擎录制 | ffmpeg 与 BililiveRecorder.Cli 合成流（已有）+ 可选 mesio 冒烟 | 文件非空、历史 completed、停止无残留 |
| 并发压测 | 5/10 路本地合成流同时录制 10–30 分钟 | 无阻塞、CPU/RSS 在线性范围、无丢段/零字节 |
| 故障注入 | kill engine 主进程、kill 子进程、断网/超时、无效 cookie、配置损坏、disk 低空间模拟、缺 ffprobe/旧 blt 目录 | 自动恢复/优雅停录/状态正确/不崩溃/诊断可见 |
| 配置热更新 | 修改 `config.json` recorder/房间/引擎类型，保存后即时生效 | 延迟 <1s（主动 reload 后 <300ms），录制不中断（非影响项） |
| 长稳 | 24h 监控 16–34 房间 + 2–3 路周期性合成录制 | 内存无持续增长、日志/历史有界、无卡死 |
| 安全 | 无 token 访问 engine 业务接口、伪造 Host/Origin、日志脱敏检查 | 401/403；日志无 cookie/token 明文 |
| 契约 | console ↔ engine API 字段/错误码/版本 | 契约测试通过 |

### 6.3 发布与回滚策略

- 每阶段先在 `npm run dev` debug 下自测（用户测试），通过后再考虑本地提交；默认不打包。
- 每个 Phase 独立提交主题，保留旧行为开关（如 log 级别、推送/轮询降级、索引开关）便于回滚；数据库/索引格式带 `version` 与损坏回退备份。
- 更新引擎源码/依赖后必须重新 `npm run build:engine`（dev 已自动）并跑 Electron Node 20 冒烟；Phase 1 的自愈与日志改造不得影响现有 daemon `/shutdown` 与 daemon.json 协议（或同步兼容旧版本一个版本）。
- 用户要求打包/升级时再跑 `npm run check:all -- --pack` / `update:local`，并先确认无活跃录制或用户接受切段。

---

## 7. 风险登记表

| 风险 | 概率/影响 | 缓解 |
|---|---|---|
| 改日志/状态落盘引入丢状态或卡死 | 中/高 | 保持状态写入原子性；先加异步队列 + 失败回退；故障注入与长稳验证 |
| 引擎监督器重复拉起/多实例 | 中/中 | 单实例锁（daemon.json pid+锁文件/端口探测）、退避与并发去重；仅 main 一个监督者 |
| CLI 迁移到 userData 后 52MB 复制/升级兼容 | 低/中 | 按 bundle hash 缓存、升级清理旧版本；保留资源目录回退路径；测试安装目录只读场景 |
| 历史/索引格式升级损坏 | 中/中 | version + 备份 + 兼容读取旧 JSONL；写入 tmp+rename；单测覆盖损坏恢复 |
| 推送（SSE/WS）引入新复杂度 | 中/中 | 保留轮询兜底；先合并/降频轮询，再做推送；契约测试 |
| vendor 补丁与上游差异扩大 | 中/中 | 补丁清单 + 最小改动 + 不碰核心算法；升级前跑双引擎回归 |
| Node 20 兼容问题复发 | 中/高 | 依赖白名单与 Electron Node 20 smoke 门禁；记录 undici 6 别名原因 |
| 旧软件/看门狗被再次拉起导致双录 | 中/高 | Phase 0 退役清单；启动检查 18010/旧进程并告警（不自动杀外部进程，明确提示） |
| GPL/LGPL 合规（若未来分发） | 低/高（个人自用）/中（若发布） | 仅自用；保留 LICENSE/NOTICE；如需分发需重新评估开源许可或进程隔离方案 |
| 录制本地磁盘写满/坏盘 | 中/高 | Phase 1 磁盘护栏与预警；录制目录与缓存分盘建议；文件完整性校验脚本 |

---

## 8. 建议立即执行的 5 件事（下一步）

1. **Phase 0.1**：给 engine 加最小跑马灯指标（事件循环延迟、RSS、同步写计数、活跃录制数）并落盘/上报诊断，先拿到真实基线。
2. **Phase 1.1/1.2**：立刻改掉引擎逐行同步日志与每 2.5s 全量状态写（收益最大、风险最低、改动集中）。
3. **Phase 1.3**：加引擎监督重启与孤儿进程清理，解决“崩了只能手动点重启”的硬伤。
4. **Phase 1.4/1.5**：治理 CLI 日志目录 + 统一 probe/去旧 blt 配置依赖，保证卸载旧软件后仍完整可用。
5. **Phase 2.1/2.2**：历史增量化 + 录像库增量索引，这是长期使用后性能退化的根源；随后再做前端推送（2.3）。

---

## 附录 A：关键文件索引

| 文件 | 职责 | 本方案关注点 |
|---|---|---|
| `recorder-engine/src/index.js` | daemon 入口/日志/daemon.json/信号 | 同步日志、CLI 日志目录、启动参数 |
| `recorder-engine/src/engine.js` | manager 生命周期/事件/房间操作/配置热加载 | 状态快照触发、事件日志、watchFile、监督接口 |
| `recorder-engine/src/store.js` | rooms/state 原子 JSON 写 | 同步全量写、异步队列/节流 |
| `recorder-engine/src/history.js` | JSONL 历史/查询 | 全量回放/全表遍历/归档索引 |
| `recorder-engine/src/server.js` | 兼容 HTTP 路由/鉴权 | Host 校验、分页查询、契约版本 |
| `recorder-engine/src/config.js` `resolve.js` | 配置默认值/平台解析 | 与 TS 配置重复、引擎类型/平台字段 |
| `recorder-engine/vendor/recorder-core/**` | 上游录制后端源码 | 补丁台账、Node 20 兼容、许可 |
| `resources/bin/BililiveRecorder.Cli.exe` `mesio.exe` | 专用录制引擎 | 日志目录/体积/权限/许可 |
| `src/main/recordingService.ts` | daemon/console 托管与 IPC 代理 | 监督/升级/孤儿清理/token 传递 |
| `src/main/index.ts` | 启动/迁移/退出/IPC | 启动顺序、退役提示、诊断集成 |
| `src/main/recorderMigration.ts` | 旧配置一次性导入 | 迁移完成后去旧依赖 |
| `src/main/config.ts` `configUtils.ts` `src/shared/recorderConfig.ts` | 配置读写/校验/脱敏 | 单一 schema、secrets 分离 |
| `src/main/douyinDanmaku.ts` `bilibiliDanmaku.ts` `ipc/liveDanmakuIpc.ts` | 监控室弹幕长连接 | 连接池/背压/退订/诊断 |
| `src/main/appLogger.ts` `diagnosticsStore.ts` | 运行日志与每日诊断 | 纳入 engine 日志/指标 |
| `recording-console/server.js` | 房间/视频/媒体 HTTP | 轮询放大、分辨率探测、响应耗时 |
| `recording-console/src/library.js` | 录像扫描/场次归并/历史 | 增量索引、元数据优先、历史增量 |
| `recording-console/src/media.js` | 探测/转封装/HLS/缩略图 | probe 统一、并发/优先级、缓存策略 |
| `recording-console/src/{blt,config,roomMeta,merger,mergerProxy}.js` | 兼容客户端/配置/缓存/旧合并 | 去旧依赖与死代码 |
| `src/renderer/src/components/RecordingConsoleView.tsx`、`recording/*`、`MonitorWallWindow.tsx` 等 | 录播 UI/监控室/回放 | 轮询整合、事件推送、隐藏暂停 |

## 附录 B：录制相关配置与默认值（当前）

- App `config.json` → `recorder`：`autoRecord`(true)、`savePath`(空=首输入目录)、`nameRule`、`checkInterval`(20s)、`maxThreadCount`(6)、`waitTime`(500ms)、`segment`(90min)、`qualityRetry`(2)、`videoFormat`(auto)、`recorderType`(默认 bililive，可选 ffmpeg/mesio/auto)、`recordRetryImmediately`(true)、`debugLevel`(none)，及 `bilibili/douyin/huya/douyu/xhs/tiktok` 平台块（quality/formatName/codecName/source/api/uid/cookie/cookieMode/doubleScreen/proxy/checkInterval/maxThreadCount/waitTime）。
- `userData/recorder/`：`rooms.json`（房间与覆写）、`state.json`（状态快照）、`history.jsonl`（录制历史事件）、`daemon.json`（端口/token/pid/entryMtimeMs）、`logs/engine-YYYY-MM-DD.log`、`legacy-import.json` 及备份。
- `userData/recording-console/config.json`：console 运行时（端口 0/回环、`blt.base/token`、`ffmpegPath`、`recordRoots`、`mergedDir`、缓存目录、`scanIntervalMs=20000`、`historyIntervalMs=120000`、`sessionGapMs=1800000`、`hls.*`、`cache.mp4MaxBytes=20GB`）。
- 录制后端支持平台：Bilibili / DouYin / HuYa / DouYu / XHS / TikTok；下载器：ffmpeg / bililive(BililiveRecorder.Cli) / mesio / auto。

---

*本文档为优化路线基线，实施时每个 Phase 需更新 CHANGELOG、必要文档与验证数据；所有验证均在本地 debug/测试环境完成，未经用户明确要求不打包安装版。*

---

## 实施进度（持续更新）

### 2026-12-31 第 1 批（Phase 0 部分 + Phase 1 主体）

| 项 | 状态 | 落地内容 | 验证 |
|---|---|---|---|
| O-01 引擎日志同步阻塞 | 已完成 | `recorder-engine/src/index.js` 改为异步批量写盘（400ms/64KB 触发，退出 flush）；debug 逐行日志默认丢弃（`VM_RECORDER_DEBUG=1` 才落盘，错误级保留）；按天+5MB 轮转并清理 14 天前日志；`engine.js` 的 `RecorderDebugLog` 非错误默认忽略 | `test:engine` 双引擎通过；引擎日志不再逐行 sync append |
| O-05 状态快照高频全量写 | 已完成核心 | 移除录制进度触发的 state 落盘；`stateChange` 仅在状态/提示真正变化时防抖落盘（平台每轮检查的重复 idle 被去重）；开始/停止/文件事件/房间操作才写 | `test:engine` 通过；录制中 state.json 仅状态变化时更新 |
| O-02 引擎崩溃无自愈 | 已完成核心 | `recordingService.ts` 增加监督器：控制台就绪后定时探活引擎（默认 15s，测试可 `supervisorIntervalMs` 覆盖），连续 2 次失败按 5s→60s 退避自动重启控制台并拉起新 daemon；`stopRecordingConsole` 停监督器并清理失败计数 | `tests/recorderEngine.test.ts` 新增“杀引擎→自动恢复”用例通过（约 4s 恢复） |
| O-03 CLI 日志污染资源目录 | 已完成 | `prepareBililiveBinary()` 首次运行将 `BililiveRecorder.Cli.exe` 复制到 `userData/recorder/bin/<size-mtime>/` 启动（同版本复用，清理旧副本；失败回退资源目录）；引擎测试也改用临时副本，仓库不再出现 `resources/bin/logs` | 集成测试断言副本存在；`resources/bin` 无日志残留 |
| O-04 无 ffprobe 探测/旧依赖 | 已完成探测统一（回退保留） | 新增 `recording-console/src/probe.js`：`probeMedia`/`probeResolution`，ffprobe 可用走原参数，缺失/失败回退 `ffmpeg -i` 解析；`media.js`、`server.js` 共用；`recording-console/test/probe.test.js` 9 条（含端到端坏 ffprobe 触发回退）；旧 blt appConfig 回退路径为兼容现有测试暂保留 | `npm run test:recording` 74 项全过 |
| O-06~O-20 | 待实施 | 历史/录像库增量化、前端推送、错误退避、配置/密钥治理、磁盘护栏等见 Phase 1/2/3 | Phase 0 基线脚本补齐后推进 |

**剩余最近下一步**：Phase 1.6 磁盘/并发护栏 → Phase 2.1 历史增量 → Phase 2.2 录像库增量索引 → Phase 2.3 前端请求合并/推送。`recording-console/src/config.js` 的旧 blt 回退待测试夹具迁移后移除。

### 2026-12-31 第 2 批（Phase 1.6 + Phase 2.1 部分）

| 项 | 状态 | 落地内容 | 验证 |
|---|---|---|---|
| O-12 磁盘/并发护栏 | 已完成核心 | 新增配置 `recorder.maxConcurrentRecordings`（默认 16，0=不限）与 `recorder.minFreeDiskGb`（默认 5GB，0=关闭）；引擎在自动检查与手动开始时检查并发数/磁盘余量（不足拒绝并报明确原因，自动检查置 `check-error`）；录制中每 60s 巡检磁盘，低于阈值自动优雅停录并记录状态提示；TS/引擎配置校验同步 | `test:engine` 新增护栏用例通过（并发拒绝 + 磁盘阈值拒绝）；配置测试通过 |
| O-06 历史增量 | 已完成核心 | `history.js` 按房间建索引；查询支持 `sinceRev` 并返回 `revision`/`epoch`（进程代次）；`/record-history/list` 透传；`blt.recordHistory` 返回元数据；`library.refreshHistory` 日常只拉增量（`sinceRev`，单次最多 1000 条变更），引擎重启/历史重置/旧版引擎自动回退全量 3 页；删除历史递增 epoch 强制重拉 | 引擎单测断言 `revision/epoch/sinceRev`；`npm run test:recording` 74 项全过；`tests/recorderEngine.test.ts` 通过 |
| O-06 历史归档压缩/启动懒加载 | 待实施 | JSONL 仍全量回放；后续按月归档 + 索引文件 | 待 Phase 2 继续 |
| O-15/O-16 等其余项 | 待实施 | 录像库增量索引、前端推送、错误退避、配置/密钥治理、场次元数据 sidecar 等 | 下一步继续 |

**说明**：本轮按用户要求未运行全量 `check:all` 门禁（留到最终打包时统一跑）；仅运行了受影响的定向测试与类型检查。

### 2026-12-31 第 3 批（Phase 2.2~2.5 + Phase 1/3 可安全落地项）

| 项 | 状态 | 落地内容 | 验证 |
|---|---|---|---|
| O-07 录像库每 20s 全量扫描 | 已完成核心 | `library.js` 目录级文件元数据缓存（owner/merged 目录 mtime + 文件元数据），`fs.watch`（persistent:false）原地修改失效，`activeRecordPaths` 始终绕过缓存；`library-index.json` 原子持久化（节流 30s、退出 flush、损坏/版本非法备份重建）；`server.js` 静默无录制时按 `idleScanIntervalMs`（默认 60s）跳过、有录制按 `scanIntervalMs`，播放/重试前按 TTL 刷新；新增 9 条索引测试（`library-index.test.js`） | `npm run test:recording` 83 项全过 |
| O-08 多窗口重复轮询 | 已完成核心 | main `requestRecordingApi` 1.2s TTL 缓存 + 同 key 并发合并，写操作/force/启停失效；导出统计；录播页/视频页/监控室隐藏暂停、恢复可见立即刷新、in-flight 防重入；缓存与 force 行为新增测试 | `tests/recordingService.test.ts` 6 项、`tests/recorderEngine.test.ts` 8 项通过 |
| O-10 检查失败无退避 | 已完成 | 引擎录制器包装层：检查失败指数退避（检查间隔 ×2^n，上限 5 分钟），成功或手动操作重置；退避期间跳过自动检查 | 代码审查 + 现有引擎回归通过（可后续加故障注入用例） |
| O-11 配置热加载/密钥 | 部分完成 | 引擎新增 `POST /reload`；`config:save` 成功后主进程 `notifyRecorderConfigChanged()` 主动推送（失败记日志，watchFile 兜底）；token 不再进 `/` 健康响应；Cookie 仍存 config.json（拆 secrets 文件待后续） | 集成测试验证 `/reload` 200、metrics 需 token |
| O-12 磁盘/并发护栏 | 已完成 | 第 2 批已落地；本批补充升级切段保护 | 第 2 批测试通过 |
| O-13 升级重启会中断录制 | 已完成核心 | 引擎包 mtime 变化时先查 `/metrics.recording`，有活跃录制则暂缓切换并保留旧引擎，下次空闲启动生效；空闲才优雅重启 | `tests/recorderEngine.test.ts` 通过 |
| O-17 可观测性 | 部分完成 | 引擎新增 `/metrics`（RSS/heap/事件循环 p99/活跃录制/退避数/历史版本）；诊断报告暂未接入 `/metrics` | `recorderEngine.test.ts` 断言 metrics 字段与鉴权 |
| O-19 安全边界 | 部分完成 | 引擎校验回环 Host（403）；`/` 最小健康信息；现有 token 鉴权、日志脱敏保留；Cookie/secrets 拆分与更全面脱敏待后续 | 集成测试通过 |
| O-20 vendor 维护 | 已完成文档 | 新增 `recorder-engine/vendor/recorder-core/PATCHES.md`（来源、许可、全部本地补丁、升级步骤） | — |
| O-09/O-14/O-15/O-16/O-18 | 待后续 | 单一 schema 生成、去 blt 兼容层/死代码、媒体并发降优先级、场次元数据 sidecar、旧组件正式退役清理 | 需较大改动/独立验证，保留在后续 Phase 3 |

**说明**：按用户要求本轮未运行全量 `check:all`（留到最终打包时统一跑）；已运行 `test:recording` 83 项、`test:engine` 3 项、`recordingService/recorderEngine` 14 项、双 strict tsc 通过。debug 验证仍用 `npm run dev`。

### 2026-12-31 第 4 批（Phase 3 收尾：O-14/O-15/O-16/O-18 + O-09 守护）

| 项 | 状态 | 落地内容 | 验证 |
|---|---|---|---|
| O-15 媒体与录制抢资源 | 已完成 | `media.js` 感知活跃录制数：转封装并发动态让路（`computeRemuxLimit`，至少 1 路）、HLS 会话上限收紧（`computeHlsMaxSessions`，至少保留 2 路）、HLS 空闲回收阈值减半（`computeHlsIdleTimeoutMs`，下限 15s）；`trackProc` 内 ffmpeg 子进程设置低于正常优先级；`server.js` refreshAll 传入活跃录制数；另修复老 ffmpeg 不支持 `-stats_period` 导致转封装失败与跟录进程退出后无法自愈（`healStalePlaylists` 重拉跟录，最多 5 次） | `media-scheduling.test.js` 17 项 + 转封装/播放/自愈测试全过；`test:recording` 102 项全过 |
| O-16 场次元数据 sidecar | 已完成 | 引擎在文件创建/完成时写 `<video>.meta.json`（原子写）；`library.js` 扫描时随目录缓存读取 sidecar，历史缺失/重启后仍可按 liveId 归并场次并展示标题/起止时间（`live.source='meta'`） | `sidecar.test.js` 2 项（无历史取 liveId/标题、同 liveId 跨 2.5h 归并）；引擎回归断言 sidecar |
| O-18 旧 biliLive-tools 回退移除 | 已完成 | `recording-console/src/config.js` 去掉 `bltAppConfig`/旧安装目录猜测/`blt.appConfigPath`；`passKey/ffmpegPath/ffprobePath` 只认运行时配置或 PATH；测试夹具迁移为临时 config 的 `ffmpegPath/ffprobePath`，ffmpeg 优先 `@ffmpeg-installer` | `test:recording` 102 项通过（probe 真实 ffprobe 用例无 ffprobe 时自动 skip） |
| O-14 死代码清理 | 大部分完成 | 删除 `recording-console/src/merger.js`；`mergerProxy.js` 精简为仅 `sameOriginWriteAllowed`；`recording-console/package.json` check 脚本去掉 `public/app.js`/`merger.js` 并补 `src/roomMeta.js`；`blt.js` 命名与兼容层保留（调用点集中在 server.js，后续再整体重命名） | `cd recording-console && npm run check` 通过 |
| O-09 配置单一 schema | 部分完成（守护） | 修复引擎 `normalizeRecorderConfig` 默认 `recorderType` 与 shared `RECORDER_DEFAULTS` 漂移（未配置时默认 `bililive`，非法值回退 `ffmpeg`）、`videoFormat` 集合与平台 quality 数字/字符串处理对齐；新增 `tests/recorderConfigSync.test.ts` 锁死双端默认值与规范化一致 | 3 项 Vitest 通过 |
| Cookie 拆分 secrets 文件 | 未实施 | 平台级/房间级 Cookie 仍在 config.json / rooms.json；自用场景风险可接受，后续如需可拆到 `userData/recorder/secrets.json` 并由引擎合并 | — |
| O-17/O-19 余项 | 部分 | 诊断报告尚未接入引擎 `/metrics`；其余按之前批次 | — |

**说明**：仍按用户要求未运行全量 `check:all`（留到最终打包）；定向验证：`npm run test:recording` 102 项、`npm run test:engine` 3 项、Vitest（配置同步/主进程集成/引擎集成）17 项、双 strict tsc 通过。

### 2027-01-01 第 5 批（收尾：Cookie secrets、blt 命名清理、诊断接入 /metrics）

| 项 | 状态 | 落地内容 | 验证 |
|---|---|---|---|
| Cookie 拆分独立 secrets.json | 已完成 | 新增 `src/main/recorderSecrets.ts`：明文 Cookie 只存 `userData/recorder/secrets.json`（平台级小写键 + 房间级 `Provider|channelId`，原子写 + chmod 600，损坏备份）；`config.ts` 保存时同步并剥离、加载时合并、`***` 占位保留、空值删除；启动 `migrateLegacySecretsOnStartup` 一次性搬迁旧 config.json/rooms.json 明文；旧 biliLive-tools 迁移直接抽取到 secrets；引擎 `--secrets` 读取并热加载、房间 Cookie 不落 rooms.json、API 传入 Cookie 被忽略（`seed` 仅内存/密钥） | `tests/recorderSecrets.test.ts` 6 项、`tests/configRecorderSecrets.test.ts` 1 项、引擎回归 4 项；`test:recording` 102 项、tsc/lint 通过 |
| blt.js 命名与兼容层清理 | 已完成 | `recording-console/src/blt.js` → `engineClient.js`（`EngineClientError`），运行配置 `blt` → `engine`；`/api/health.blt` → `engine`、`/api/overview.bltError` → `engineError`；主进程 `bltOnline` → `engineOnline`、`probeBiliLiveTools` → `probeRecorderEngine`、运行时配置 `blt` → `engine`（旧 `blt` 键不再保留）；渲染层/环境类型/CSS 类同步改名 | `test:recording` 102 项、`tests/recordingService.test.ts`/`recorderEngine.test.ts`/`recordingPanels.test.tsx` 22 项、双 tsc 通过 |
| O-17 诊断报告接入引擎 /metrics | 已完成 | 新增 `src/main/recorderMetrics.ts`：读 daemon.json 取 port/token 请求 `/metrics`（1.2s 超时、白名单标量字段、异常返回 null）；`diagnostics:getReport`/`exportReport` 生成报告时插入 `## 录制引擎指标` 段（RSS/Heap、事件循环 p99、房间/录制/退避、历史 revision/epoch、运行时长）；事件追加落盘的日报保持同步不附加 | `tests/recorderMetrics.test.ts` 14 项、`tests/diagnosticsStore.test.ts` 新增 3 项、eslint/tsc 通过 |
| 剩余 | — | 仅保留可选增强（如自动更新/更多平台测试），核心优化计划已全部完成 | — |

**说明**：按用户要求本轮未运行全量 `check:all`（留到最终打包）；定向验证：`npm run test:recording` 102 项（首轮 1 项偶发失败、连续复跑 102/102 通过）、`npm run test:engine` 4 项、相关 Vitest 60 项、双 strict tsc 与改动文件 ESLint 通过。

### 2027-01-01 第 6 批（彻底脱离外部 biliLive-tools 工具）

- 删除 `src/main/recorderMigration.ts` 及启动导入逻辑/对应测试：App 不再读取 `%APPDATA%/biliLive-tools/appConfig.json`，安装版/开发版数据已提前一次性导入完成（34 间房 + 3 个房间 Cookie 已拆入 `secrets.json`）。
- `recorder-engine/vendor/biliLive-tools/` 改名为 `vendor/recorder-core/`（来源/许可/补丁台账保留在 `PATCHES.md`）；源码/文档不再出现旧工具路径。
- 移除旧端口/旧命名：`recording-console` 默认 `engine.base` 置空（运行时由主进程写入，不再回落到 18010）、运行配置环境变量 `LAN_DASHBOARD_CONFIG` → `RECORDING_CONSOLE_CONFIG`、日志前缀 `[lan-dashboard]` → `[recording-console]`；测试夹具移除旧安装目录兜底；源码注释里的旧工具名改为「上游录制组件」。
- 验证：`test:engine` 4 项、`test:recording` 102 项、相关 Vitest 59 项、双 strict tsc、ESLint、`check:docs` 全过（未运行全量 `check:all`/未打包）。

### 2027-01-01 第 7 批（UI 设置补齐）

- 录播设置页新增可编辑的录制引擎设置（基础/参数与护栏/平台画质与 Cookie）与引擎实时指标卡片；
- 房间编辑弹窗支持画质/分段/录制引擎房间级覆写（null 清除跟随全局）；
- `GET /api/engine/metrics` 代理引擎指标；主进程 `config:load` 对渲染层脱敏录播 Cookie；
- 验证：`test:engine` 5 项、`test:recording` 104 项、SettingsPanel/房间面板/配置相关 Vitest 30 项、双 tsc、ESLint、边界检查、`check:docs` 通过（未运行全量 `check:all`/未打包）。

### 2027-01-01 第 8 批（Tier1 录完即合 + 备份/防睡眠/指标修复）

- **录完即合**：`recording-console` 新增 `listMergeCandidates` 与 `GET /api/merge-candidates`；`src/main/autoMergeCompleted.ts` 每 30s 自动合并新结束场次（首启 since=now-10min 保护、去重/重试/输出已存在跳过）；主设置抽屉新增「录完自动合并」开关（默认开）。
- **自动备份**：新增 `src/main/recorderBackup.ts`，启动后与每 6h 备份 config/rooms/secrets/history 到 `recorder/backups/`（24h 节流、7 天/10 份保留）。
- **防睡眠**：录制中通过 `powerSaveBlocker.prevent-app-suspension` 阻止系统睡眠。
- **修复**：诊断报告白名单把 `historyEpoch` 按字符串处理，不再丢失 epoch。
- 验证：`test:engine` 5 项、`test:recording` 108 项、新增/相关 Vitest（autoMergeCompleted 16、recorderBackup 12、recorderMetrics/诊断 等）通过、双 tsc、ESLint、`check:docs` 通过（未运行全量 `check:all`/未打包）。

### 2027-01-01 第 9 批（事件推送 + 系统通知）

- 主进程新增 `subscribeRecordingUpdates` 与 `recording:updated` IPC 广播（写操作/force 刷新/overview 3s 签名对比/引擎重启）；preload 暴露 `onRecordingUpdated`；录播页/监控室/录像回放订阅后即时刷新，推送可用时兜底轮询放宽为 15s/20s。
- 新增 `src/main/notifier.ts`：自动合并完成、磁盘低于阈值（30 分钟去重）弹系统通知。
- 测试：新增 `tests/notifier.test.ts`、`tests/recordingPush.test.tsx`，`tests/recordingService.test.ts` 增加推送订阅断言。
- 验证：相关 Vitest（notifier/recordingService/push/panels/settings 等）与双端 tsc/ESLint 通过（未运行全量 `check:all`/未打包）。

### 2027-01-01 第 10 批（封面预热 + 指标趋势 + 任务栏/托盘反馈）

- 录制完成预热封面：引擎写入 `dataDir/thumbs/<sha1>.jpg` 与 sidecar.thumb；录像库读取并随磁盘索引保留 meta；`media.ensureThumb` 直接复用（新增 `thumb-sidecar.test.js` 5 项、引擎回归断言）。
- 指标趋势：主进程每 60s 采样引擎指标写入 `recorder/metrics-history.jsonl`，诊断报告追加 24h 峰值摘要（新增 `metricsHistory.ts` 13 项测试 + 指标/诊断补测）。
- 任务栏进度条（合并/转码）与托盘录制路数提示。
- 验证：`test:engine` 5 项、`test:recording` 113 项、相关 Vitest 通过、双 tsc/ESLint/check:docs 通过（未跑全量 `check:all`/未打包）。

### 2027-01-01 第 11 批（录完即合下沉常驻引擎：关 App 也能自动合）

- 引擎新增 `autoMerge.js`（分组/命名/FFmpeg concat 合并）与 `runDaemonAutoMerge` 30s tick；通过 `userData/app-heartbeat.json` 判断 App 是否在运行，关闭后自动接管合并（延迟 90s、仅 24h 内、去重/重试/输出已存在跳过），结果日志 `recorder/daemon-merges.jsonl`。
- 主进程维护心跳（20s，退出写 stopped）并每 20s 用 `daemonMergeSync.ts` 增量导入后台合并结果到 `mergedSessions` + 系统通知。
- 验证：`test:engine` 9 项、`test:recording` 113 项、Vitest（daemonMergeSync/autoMergeCompleted/recordingService/recorderEngine 等）33+ 项、双 tsc/ESLint/check:docs 通过（未跑全量 `check:all`/未打包）。

- 补充：FFmpeg 路径支持 `VM_FFMPEG_PATH` 环境变量或随包 `resources/bin/ffmpeg.exe` 覆盖（可放入新版静态 FFmpeg 取代 2018 旧构建，无需改代码；默认仍回退 `@ffmpeg-installer`）。

### 2027-01-01 第 12 批（手机端录播控制 + 录像回放）

- 手机控制面板新增「录制 / 录像」tab（默认录制）：房间概览/筛选/搜索、开始/停止/切割/监控开关/备注/删除、快捷添加直播间、录像库封面与点播播放器；
- `controlServer` 新增 `/api/recorder/*` 代理（会话鉴权、URL 重写、媒体/封面 Range 流式转发）与 SSE `/api/recorder/events`（fetch 流订阅，断线重连、兜底轮询）；
- 按用户要求不含手机提醒；
- 验证：`tests/recorderMobileProxy.test.ts` 7 项 + 控制服务/录播服务/解构/边界共 32 项通过，双 tsc、ESLint、client `node --check`、`check:docs` 通过（未跑全量 `check:all`/未打包）。
