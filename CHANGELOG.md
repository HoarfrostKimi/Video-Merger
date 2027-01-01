# CHANGELOG.md — 项目更新日志（每次改动都要维护）

> **维护规则（给所有人与 AI）**：
> 1. 每次修改代码、行为、安全策略或构建方式，提交前在本文件 **`## [Unreleased]`** 下按「安全 / 修复 / 功能 / 工程与文档」补 1–3 行具体说明（写清用户可感知的变化和涉及的关键点，不写“优化了一些代码”这种空话）。
> 2. `npm test` 会自动跑 `scripts/check-docs.mjs` 检查本文件结构、配置版本号与 `AGENTS.md` 同步、README 无过时说法；GitHub CI 会额外检查代码变更必须同步改本文件。
> 3. 发新版只需跑 `npm run release`，它会自动把 `[Unreleased]` 归档成 `## [vX.Y.Z] - YYYY-MM-DD` 小节并重置 `[Unreleased]`（`[Unreleased]` 为空会拒绝发版）。**不要手动删除历史版本记录**，保证可追溯。

## [Unreleased]

<!-- 每次改动在这里按类型记录 1–3 行；npm run release 会自动把这里归档为下一个版本小节 -->

### 工程与维护

- "README 简介同步 v2.0.1：开头定位与下载信息更新为内置录制引擎/整场回放/手机面板 UI 3.0（v2.0.1 约 150MB），核心功能表补手机面板四页签与媒体票据、录播整场时间轴与扫码登录，安装章节改用最新版本号"

## [v2.0.1] - 2027-01-01

### 功能

- 左侧新增「录播」页：主进程托管内置录播控制台子进程，保留直播录制、监控室、录像回放与快捷添加；内嵌时隐藏重复导航与合并页，录制引擎 biliLive-tools 继续独立运行
- 监控室拆分为独立原生窗口（单例/F11全屏/标题监控室），监播墙升级基础网格+每房间跨度并兼容迁移旧数据，录播页统一视觉与三页签
- 新增主进程统一运行日志（userData/logs/app-YYYY-MM-DD.log）：镜像主进程 console 与录播子进程输出，写入前脱敏，按天+5MB 轮转并保留 7 天；新增 npm run logs:app 查看日志尾部
- 监控室和页内直播预览改为直连 biliLive-tools 原始直播链接（FLV 用 mpegts.js 低延迟播放），直连失败才兜底服务端 HLS 转封装
- 监控室新增顶部独立飘弹幕（从右向左滚动、不遮挡监控画面、支持显示/隐藏），弹幕整合 biliLive-tools 的抖音直播弹幕方案（主进程取游客 Cookie + webmssdk 签名连接 `webcast/im/push/v2/`，PushFrame/Response/ChatMessage 解包并回发心跳与 ACK，隐藏弹幕即退订断开）；移除单格底部音量进度条及伸展占位，控件改为紧凑按钮组
- 录播引擎改为内置无头常驻服务：整合 biliLive-tools 录制核心与配置迁移，去除外部软件与界面依赖
- 录播后端补全：整包拷入 biliLive-tools 录制源码（全平台），启用 BililiveRecorder.Cli/mesio 专用引擎并随包携带，支持 recorderType 选择；开发默认 debug 启动
- 录播设置页支持编辑录制设置/平台画质与Cookie并展示引擎实时指标；房间支持画质/分段/引擎覆写；config:load 脱敏录播Cookie
- 新增录完自动合并（事件索引驱动，可设置开关）、录播配置每日备份与录制防睡眠，修复诊断报告 historyEpoch
- 录播状态改为主进程事件推送（前端订阅即时刷新并放宽轮询），自动合并完成/磁盘不足弹系统通知
- 录制完成预热封面并复用、引擎指标 60s 趋势采样接入诊断报告、合并转码任务栏进度与托盘录制路数提示
- 录完即合下沉常驻录制引擎：App 关闭时自动合并新结束场次，App 启动后增量导入结果并发系统通知
- 手机控制面板新增录播界面：录制房间管理与录像回放，后端 /api/recorder 代理 + SSE 推送 + 媒体 Range 转发
- 录播设置与房间编辑改用中文下拉选项：检查间隔/检查线程/分段时长/画质重试/并发/磁盘保护及各平台画质、格式全部给可读选项，不再手填数字；旧配置非预设值保留为「当前设置」
- 录播控制台房间列表改为开播优先排序：录制中→直播中→监控中→未监控，同组保持原顺序
- 移除浏览器扩展投稿整套方案（扩展目录、本地文件服务、插件联动/投稿引擎/最小化浏览器等旧开关），投稿统一走原生 CDP；configVersion 升至 v2 自动迁移旧配置
- 录像回放改为分段秒开：后端 /api/videos/:id/segments 返回按段 Range 清单，前端 SegmentedVodPlayer 支持章节跳转/倍速/进度记忆/快捷键/截图/画中画/系统媒体控制，跟录跨段自动续读
- 录播回放设置与原生能力：设置页可调 MP4 缓存上限/转封装并发/推流上限并一键清理预览缓存，回放页支持合并这一场与整场 MP4 下载，新增独立播放器窗口（置顶 F9/全屏 F11/副屏）与全局媒体键
- 录播设置各平台登录 Cookie 支持扫码登录：打开独立登录窗口（独立持久化 partition），登录后一键获取该平台 Cookie 回填表单，覆盖哔哩哔哩/抖音/斗鱼/小红书/TikTok
- "手机控制面板对齐桌面端操作习惯：底部导航改为 工作台/录播(房间管理·录像回放)/已合并/设置；工作台分组可展开分段并单组合并、空闲不再显示常驻状态卡（已合并数量改 tab 角标）；录像回放分段秒开（±10s/上下段/倍速/进度记忆，FLV·TS 按需加载内嵌 mpegts.js，失败自动跳段，清单不可用回退整场转封装）"
- "手机录像回放改为整场统一时间轴（同电脑端分段播放体验）：进度条与时间显示整场总时长，拖动到任意位置自动定位对应分段+段内偏移并跨段续播；断点续播改存整场绝对秒数；拖动时预览时间、松手跳转"
- "手机端 UI 3.0 视觉升级：紧凑磨砂顶栏（动态副标题）+ 统一 20px 圆角卡片/胶囊筛选/搜索框，房间操作改主按钮占满一行+次级四等分，录像卡片、分组展开、已合并预览、设置表单、底部导航与回放控制条全套重绘"

### 工程与维护

- 优化 README 与 GitHub 项目简介：补充 2.0 亮点、浅/深色界面截图、安装与多目录指南、AI 维护工作流和完整命令表；补充 MIT LICENSE
- 补充开发环境 Node ≥22.19 约束（package.json engines.node + .nvmrc）；录播回归测试夹具目录 recording-console/public-p0test 加入 electron-builder 排除与 .gitignore，避免测试中断残留被打进安装包
- 同步录播原生 React 架构（无 iframe/?embed=1/public）到 AGENTS.md、AI-ONBOARDING 与 README，修正 AI-ONBOARDING 中过时的 CDP「一稿一页」流程描述，并补充录播工作区使用说明
- 新增 recordingApi 纯函数（parseQuickAddInputs、formatBytes/Duration/DateTime/Relative、resolveMediaUrl、formatApiError）单测；mobilePanel 空 catch 补充原因注释
- Home.tsx 拆分出 useAppConfig / useScanWorkspace / useUploadFlow / useMergeController 四个 hooks，新增 shared/errorMessage 统一异常文案
- 录播 VideosPanel / RoomsPanel 拆出预览 hooks、展示子组件与纯函数模型，全仓 catch-any 与 unknown 类型收口并补单测
- 接入 ESLint（TS/TSX 推荐规则 + react-hooks + no-explicit-any，tests 对测试桩放宽）与 Prettier 配置，npm run lint 并入 check:all 成为第 9 道门禁；新增 lint:fix/format 脚本，暂不对全仓强制格式化
- 新增 tests/recordingPanels.test.tsx（8 条 jsdom 交互测试），覆盖 VideosPanel 加载/点播/跟录回退/主播目录/搜索防抖与 RoomsPanel 统计筛选和主操作按钮
- 拆分大文件：global.css 按原有分节拆到 assets/styles/global/ 下 9 个样式分片（global.css 仅保留 @import 聚合，层叠顺序不变）；uploader.ts 的标题解析与 TIMEOUTS 抽到 biliUploader/title.ts 并从 uploader.ts 重导出
- 录播优化第1批：引擎异步日志/状态降频、监督器自动重启引擎与CLI工作副本、统一媒体探测与ffmpeg回退
- 录播优化第2批：引擎并发/磁盘护栏与历史增量同步（revision/epoch/sinceRev）
- 录播优化第3批：录像库增量索引/静默扫描、主进程请求缓存合并与前端轮询、引擎metrics/reload/退避/升级保护
- 录播优化第4批：媒体动态并发与低优先级、场次元数据sidecar、移除旧biliLive-tools配置回退与死代码、配置双端一致性守护
- 录播优化收尾：Cookie 拆分到 secrets.json、移除 blt 命名兼容层、诊断报告接入引擎 /metrics
- 彻底脱离旧 biliLive-tools：移除旧配置导入迁移、旧端口/旧环境变量/旧目录兜底与 vendor 改名 recorder-core
- FFmpeg 路径支持 VM_FFMPEG_PATH 或 resources/bin/ffmpeg.exe 覆盖（便于换新版静态构建）
- playlist-heal 回归测试在 Windows 上对 index.m3u8 的 rename 偶发 EBUSY，改为带重试，保证本地门禁稳定
- "手机端播放排查日志：主进程记录 /api/video-stream（200/206/401/404/Range/中断）与 /api/recorder 分段与媒体请求，新增 /api/client-log 接收手机端播放器错误上报"

### 修复

- 扫描过滤已合并场次时，若 mergedSessions 记录缺失，按新格式 MP4（标题_日期_HHMMSS）的日期+标题+开始时间精确兜底识别，避免已合并场次重新出现在待合并列表
- 录播内嵌页适配生产 CSP，并避免背景模糊合成导致 iframe 白屏；切换工作台后录播页保持不重建
- 修复录播页内视频预览在列表滚动后打开时落在视口外、看起来没反应的问题：预览区改为吸顶并挡住下方内容，打开新视频时把列表滚回顶部
- 录播回放分段加载失败：/media/* 对本地来源（dev server、file://）回显 CORS 白名单，mpegts.js 恢复跨域拉流；分段清单过滤 0.x 秒断流碎片段，单段失败自动跳下一段
- 录像回放页改为固定视口布局：整页不再滚动，预览与筛选栏固定，卡片列表在 .vm-rv-scroll 内部滚动；预览高度随窗口自适应，窗口较矮时为列表保留约 300px
- 独立播放器：打开独立窗口后自动关闭主窗口页内预览（不再同时播两路）；窗口按视频宽高比自动调整尺寸（竖屏自动变窄高，保持在屏幕内），最小窗口尺寸放宽到 320×240
- 录播设置平台字段布局：改为 flex 自动换行（每项 236~460px），修复长下拉文案被截断与右侧大片空白（auto-fit 遇整行 Cookie 列不折叠导致每列仅 150px）
- 录播工作区小窗口适配：页头/标签栏/内边距自动压缩、回放预览高度随窗口收缩并支持一键「收起画面」折叠成标题栏、窄窗主播目录隐藏次要信息，小窗口下卡片列表可用高度大幅提升
- 回放预览小窗口下高度调大（46vh/380px，较矮窗口 40vh/320px），预览底边新增可拖拽分隔条调整预览/列表比例（双击恢复默认，比例记在本地）
- "手机端视频预览打不开/播放断流：/api/video-stream 改用 res.on('close') 释放读流（req.on('close') 在 Node 16+ 请求体收完即触发，会立刻销毁流），并补全 Range 206 回归测试；修正已合并文件名解析被吞掉的反斜杠正则"
- "主进程启动崩溃修复：mpegts.js 改为运行时读取 node_modules 文件，不再用 ?raw 导入（electron-vite 会把 node_modules 的 ?raw 依赖 externalize 成 require('mpegts.js/dist/mpegts.js?raw')）；verify:pack 增加 ?raw 残留与 mpegts.js 随包校验"
- "手机录像回放分段加载失败（mpegts NetworkError）：分段地址改为绝对 URL（new URL(url, location.href)），避免 blob: Worker 内无法解析相对路径 /api/... 导致 fetch 立刻失败且服务端收不到请求"
- "手机录像回放显示 1000 多个小时：mpegts.js 播 FLV 时 MediaSource 时长是 0xFFFFFFFF（实测 video.duration≈4294971s≈1193小时）且不会触发 ended；回放播放器改自绘控制条（播放/进度/时间/倍速，不用原生 controls），进度与时长一律取分段清单真实时长，并以 350ms 看门狗按真实段长自动切下一段"
- "合并成品录像/已合并预览在手机端 401 播不了（未合并可看）：原生 <video> 请求不带 Cookie/无法加 X-Token；新增 /api/media-ticket 资源绑定短时票据（?mt=，10 分钟过期、清会话同步失效、只限两类媒体路径），/api/video-stream 与 /api/recorder/media/* 验票放行，手机端视频与分段播放统一附带票据"
- "已合并视频预览从全屏遮罩浮层改为页内卡片：不再盖住顶部标题/底部导航/列表，也不锁页面滚动；卡片带文件名标题与关闭按钮，切文件原地更新，预览时可继续勾选和切换页面"
- "手机端遮挡与顶部空白：录像回放播放器也从全屏遮罩改为页内深色卡片（不盖标题/底部导航/列表、不锁滚动、切页自动收起）；顶栏去掉 env(safe-area-inset-top) 并收紧内边距，修复夸克等浏览器下工作台离顶部过远"

## [v2.0.0] - 2026-12-30

### 修复

- CDP/扩展识别B站「等待视频上传完后会自动提交」文案（原写成「完成后自动提交」导致误判第1个失败并中止整批）
- B站成功页文案为「稿件投递成功」时 submitLanded 未识别导致误报 120s 未落地并中止整批；CDP 探针/旧标签探针/扩展提交信号统一补认「投递成功/投递完成」
- CDP 投稿支持提前投稿模式（不等上传完成，表单填完即点「立即投稿」并确认等待自动提交）；批内后续视频新开独立标签页，避免早投锁定整页导致同批后续视频无法投递
- CDP 投稿恢复 12-30 前的早投行为（表单填完立刻点「立即投稿」不等上传、不等落地），并加固旧投稿页回收：innerText 为空时退回 textContent、读不到正文一律保留，不再误关等待自动提交的在传页；页面探针 body 为空时不再抛错
- CDP 投稿彻底恢复 12-30 之前旧版同页流程：第 1 个视频走主上传区，第 2 个起点「添加视频」入队并点对应卡片切表单，表单填完立刻点「立即投稿」不等上传；移除每视频新开标签页的做法
- 窄窗口响应式适配：折叠侧栏主题按钮不再竖排，Hero 保持双列聚焦，Dock 在窄屏/矮窗口缩为右下角紧凑胶囊避免遮挡
- 设置抽屉恢复为改版前原样，设置项与交互保持不变
- 首页路径与输出目录改收进待合并场次卡头部的「扫描范围」胶囊弹层，移除大块路径卡，保留多目录增删、输出目录与扫描全部功能
- 侧栏品牌图标改用应用同款 resources/icon.png，与窗口/任务栏图标保持一致
- 扫描范围弹窗改为视口居中自适应模态框，窄窗口/矮窗口自动缩放并支持内部滚动，避免内容露在窗口外
- 待投稿文件与清理文件弹窗改为视口内居中自适应：限制最大高度、表格高度随窗口缩小、底部操作栏固定可见，不再被窗口底部裁掉
- 修复关闭扫描范围/待投稿文件弹窗后页面整体无法点击的问题：移除对 AntD 弹窗遮罩层 display 的强制覆盖，弹窗关闭后不再残留透明遮挡层
- 修复窗口宽度 1180px 以上时底部悬浮操作栏整体右移导致「一键合并」按钮超出窗口右边界的问题：底部 Dock 不再继承主内容区的 width:100% 约束

### 工程与维护
- 注入构建信息（版本号 + git commit 短哈希 + 构建时间）到 `__APP_BUILD_INFO__`：CDP 日志首行与设置页底部均可核对具体代码版本，杜绝同名 `v1.0.0` 分不清装的是哪一版（`0ff60c0`）。
- `electron-builder.yml` 的 `files` 改为正向白名单（只收 `out/main|preload|renderer`、`resources`、`package.json`），并新增 `npm run verify:pack` 自动校验 asar 无杂质、真实外部依赖与 unpacked 资源齐全（`0ff60c0`、`f4828f2`）。
- 新增 `npm run update:local`（构建打包 → 关闭运行中的旧 App → `/S` 静默安装 → 重启新版，支持 `--dry-run`）与 `npm run release`（干净 master 校验 → 门禁与白名单包校验 → 递增版本并同步扩展 manifest → 自动归档本文件 → commit/tag/推送，均支持 dry-run）（`0ff60c0`）。
- 引入 `jsdom` 与 `tests/fixtures/dom/` 脱敏真实页面 HTML 快照回放测试（封面 4:3 有图/16:9 空、双有图、可见范围精确类名），替代部分手写假 DOM 桩（`08347f5`）。
- 新增 GitHub Actions `.github/workflows/ci.yml`（Windows 云端自动跑 strict typecheck、Vitest + 扩展 dist 一致性、生产构建）（`27ab390`）。
- 新增本更新日志 `CHANGELOG.md` 与自动一致性检查 `scripts/check-docs.mjs`（接入 `npm test` 和 CI，release 自动归档 `[Unreleased]`）。
- 新增 scripts/run-vitest.mjs 统一用真实盘符路径启动 Vitest，npm test 在小写盘 cwd 下直接可用（代码级根治 reading config 双 runner 崩溃）
- 新增 npm run check:all 一站式自检门禁（支持 --json 输出与 --pack 含打包校验）与 npm run change 自动向 [Unreleased] 追加记录
- 自动生成代码地图 CODEMAP.md 并由 check:docs 校验新鲜度；统一 CLAUDE/GEMINI/cursor/copilot 入口指向 AGENTS.md
- 新增 npm run ai:context 一键生成给云端网页 AI 的脱敏上下文包（白名单防密钥/.env/本地配置泄漏）与 AGENTS.md AI 全程自助工作流
- check:docs 增加 GitHub Actions workflow 键名 schema 校验并把 --ci 对比基线改为 github.event.before，修复 ci.yml 手改产生的非法键导致云端 0 jobs 失败
- 新增 .gitattributes 强制 LF 并去掉 .mjs shebang，根治 Windows autocrlf 检出 CRLF 后 Vite 转换报 Invalid or unexpected token；p1MainLogic 补 electron mock 支持 CI --ignore-scripts 免二进制跑单测
- 新增 docs/AI-ONBOARDING.md（三条核心数据流、两种投稿引擎对比、30+ 项修改任务速查表），check:docs 自动校验表中路径永不失效
- 升级 npm run ai:context 为自包含交接包生成器（默认内嵌上手全文与核心模块全文，支持 --lite 与 --out 指定桌面路径）；parseFileName 导出生产函数替代测试自抄假实现
- 新增架构依赖方向门禁 check:boundaries（shared 纯函数禁 electron/node 内置模块、renderer 禁引 main/preload、扩展独立自包含禁裸包）并接入 npm test 与 check:all；引入 @testing-library/react 补 SettingsDrawer/MergeActionBar 真实挂载交互测试
- 移除 GitHub Actions 云端 CI 与全部 --ci 专用检查、workflow schema 校验函数；日常改代码只在本地提交与跑 check:all，文档与 AGENTS 明确默认严禁 git push / 推 tag（仅用户明确要求时才上传）
- electron-builder.yml 设 publish: null 永久禁用发布器；npm run dist 改走纯本地 scripts/build-dist.mjs（自动清除 CI 变量、禁签名探测、不联网上传）；npm run release 默认只在本地递增版本、归档 CHANGELOG、commit 与打本地 tag（显式 --push 才上传）
- AGENTS.md 固化用户锁定的 CDP 投稿旧版流程（填完即投不等上传、同页添加视频顺序投、不新开标签页）
- 新增 AI 故障维护工作流文档与 npm run maintenance:report 命令，诊断包附带最近每日故障报告，并补充 DiagnosticsStore 单元测试

### 功能
- 设置页新增「导出诊断包」按钮：一键打包版本信息、脱敏后的配置（所有 password/token/secret/cookie/passkey 字段替换 `***`）、近期 CDP 日志尾部和最近 5 张失败截图为 zip（`d39d3f9`）。
- 新增 `configVersion` 配置迁移机制（当前 v1）：自动清理死字段 `outputFileName`、收敛数值与枚举范围、非法可见范围回退私密，保留用户显式开关，迁移后原子写回配置（`0d7f165`）。
- 合并后自动动作收敛为纯函数 `computePostMergePlan` 接入桌面手动合并与定时合并，矩阵写入 `AGENTS.md` 并覆盖 128 种组合不变量测试（`0d7f165`）。
- 将手机控制面板 843 行内嵌 HTML/JS 模板拆为独立 mobilePanel.html 与 mobilePanel.client.js（输出逐字节一致）；index.ts 系统/文件服务 IPC 拆入 src/main/ipc/；Home 合并任务构建与汇总抽纯函数 mergeTasks.ts
- 新增项目专属维护 MCP Server（scripts/mcp-server.mjs，零新增依赖 stdio 实现，附根目录 MCP 配置文件）：提供代码地图查询、限定 tests 目录的定向测试、白名单文档读取、CDP 日志与失败截图读取、只读 Chrome DOM 探针（只发 Runtime.evaluate），并配 stdio 与模拟 CDP 集成测试
- CDP批量投稿改为「一稿一页」串行：传完再点投稿并确认落地后回干净页投下一个，去掉早投锁页与「添加视频」分P路径
- UI 全面改版为 Aurora Glass 工作台（Apple Liquid Glass 风格）：新增悬浮玻璃侧栏与聚变核心主控焦点，重绘路径/场次/详情/底部 Dock/设置弹窗/手机面板，并让深色主题变量覆盖 Portal 弹层
- 支持同时添加多个输入目录（B站/抖音等）：新增 inputFolders 数组并兼容旧 inputFolder/inputFolder2，扫描、定时合并、清理与手机控制端统一扫描全部目录
- 新增每日故障报告与首页健康通知：自动记录未捕获报错、窗口无响应、主/渲染线程卡顿、进程崩溃与异常退出，生成脱敏 Markdown 报告并支持首页一键复制给 AI / 导出，安装版下次启动可补记上次异常退出

## 2026-12-29（安全/稳定性大修与仓库整理 · 已推送 master 至 `0e3e227`）

### 安全
- 手机控制面板改为 scrypt 密码哈希存储（存量明文登录时自动迁移）+ 随机内存 Session（HttpOnly Cookie）+ 视频流会话鉴权 + `/api/auth-status` 不再泄露凭据；HTTP 配置修改限 7 键白名单、去掉 CORS `*`，移动端改事件委托消除内联 XSS（`3afb311`）。
- Preload 仅暴露受控 `window.api`（去 `electronAPI`、不透传事件对象），生产构建注入严格 CSP，危险 IPC 增加路径/后缀/协议校验并修 `mergedFiles:delete` 目录逃逸（`a6428cd`）。
- 打包排除私钥/CRX，Local State 仅原子修改自有 `bili-profile`（`a534244`）。
- `fileServer` 改随机文件 ID/下载令牌/一次性批次令牌并校验 Host/Origin；扩展 `autoFiles` 只信本机令牌 URL、失败即抛错不发假完成信号；MP4 box 解析加边界与大小上限（`95a4a11`）。
- 扩展权限最小化（去 `activeTab`、`host_permissions` 收窄 `127.0.0.1`），配置与错误报告迁进隔离的 `chrome.storage.local` 并迁移旧 `localStorage`（`2c81b40`）。

### 修复（桌面、FFmpeg、CDP、扩展）
- 修复 `config:updated` 事件名不一致、合并 `finally` 误清插件轮询、Hook 依赖缺失、首扫写死 2.5、合并异常卡死锁 UI、双开无单实例锁、托盘图标切换与退出确认；自动清理改默认关闭并移入回收站（`3afb311`、`d44e548`）。
- 主进程增加原子覆盖替换与失败回滚（绝不先删原文件）、stderr 截断与按行进度解析、磁盘空间并发预留、配置损坏保护（`.bak` 备份 + 拒绝覆盖）、目录级 `fs.watch`、扫描去重与录制中过滤、定时合并漏跑补跑与防重叠（`70eeeb1`）。
- CDP 增加调试端口与 WS URL 回环白名单、启动参数校验、隔离世界探针（`Page.createIsolatedWorld`）、`pageAgentSource.js` 真实 JS 文件模块化、提交正信号不盲点二次、防串稿与实例内去重（`e7ba9a5`）。
- 桌面与手机 UX：取消合并、失败汇总持久化与重试、重名确认、设置数值/密码/目录 2/未保存提示与端口真实监听状态、筛选全选统一、清理弹窗单文件勾选、投稿弹窗大小/搜索/单文件删除/超时解锁、CDP 独立状态条（`1b3c1c5`）。
- 扩展改为逐个流式下载-上传流水线（不一次性把整批 Blob 驻留内存），支持停止后续任务、草稿模式、公开可见确认、风控验证码人工等待与草稿恢复点「不用了」、双比例独立裁图（`2c81b40`）。
- CDP 封面上传改回老方案（点对应比例标题/画布切 `active` → 点上传封面 → 真 file chooser 传图），点「完成」前硬核对 4:3 与 16:9 画布都有图，完成按钮被窗口下沿截断时走元素级点击兜底（`2bc160e`、`0e3e227`）。

### 工程与清理
- 开启两套 tsconfig `strict: true`，抽共享配置范围与命名规则（`d614448`）。
- 卸载未使用的 `zustand`、`dayjs`、`@electron-toolkit/preload`，停掉本地 Qoder `post-commit` 钩子，把源码字符串假门禁测试全部换成真实行为测试，新增扩展 `dist` 一致性检查串入 `npm test`（`9b85fd5`）。
- 清理约 468MB 缓存与旧资料（移到外部备份目录，未永久删除）、32 个一次性探针脚本与过时文档，新增 `AGENTS.md` 维护指南与扩展 README；修复 `tsc -b` 污染 `out/` 与源码目录（`dcfdffb`、`6528ceb`）。
