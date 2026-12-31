# Video Merger · 视频合并工具

> 把录播姬 / BililiveRecorder 产生的 FLV 分段，按场次无损合并成 MP4 的 Windows 桌面工作台。

<p>
  <a href="https://github.com/HoarfrostKimi/Video-Merger/releases/latest"><img src="https://img.shields.io/github/v/release/HoarfrostKimi/Video-Merger?style=for-the-badge&logo=github&label=Release&color=3b82f6" alt="GitHub Release"></a>
  <img src="https://img.shields.io/badge/Platform-Windows%2010%20%7C%2011-0ea5e9?style=for-the-badge&logo=windows&logoColor=white" alt="Windows 10 / 11">
  <img src="https://img.shields.io/badge/Electron-33-47848F?style=for-the-badge&logo=electron&logoColor=white" alt="Electron 33">
  <img src="https://img.shields.io/badge/React-18-149ECA?style=for-the-badge&logo=react&logoColor=white" alt="React 18">
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript strict">
  <img src="https://img.shields.io/badge/License-MIT-22c55e?style=for-the-badge" alt="License MIT">
</p>

**基于 Electron 33 + React 18 + TypeScript（strict）+ Ant Design 5 的录播工作台**：多目录扫描、FFmpeg `stream copy` 无损合并、定时自动合并、自动清理、手机局域网控制、B 站自动投稿，以及一套让 AI 能接手修 Bug 的每日故障报告与维护工作流。

**⬇️ [下载 v2.0.0 安装包（Windows 10 / 11 x64，约 95 MB）](https://github.com/HoarfrostKimi/Video-Merger/releases/latest)**  
内置 Chromium 与 FFmpeg，无需另装；安装包暂未做代码签名，首次运行如弹出 SmartScreen 提示请选择「仍要运行」。

<p align="center">
  <img src="docs/screenshots/main-light.png" alt="Aurora Glass 工作台 · 浅色模式" width="49%">
  <img src="docs/screenshots/main-dark.png" alt="Aurora Glass 工作台 · 深色模式" width="49%">
</p>
<p align="center"><sub>Aurora Glass 工作台 · 浅色 / 深色模式（截图使用演示数据）</sub></p>

---

## 2.0 有哪些不一样

- **Aurora Glass 视觉系统**：玻璃拟态侧栏、聚焦式 Hero 合并控制台、底部悬浮 Dock，浅色 / 深色主题一键切换；窗口缩小时侧栏、Hero 与 Dock 自动适配，弹窗始终完整落在视口内。
- **多输入目录**：同时管理 B 站、抖音等任意多个录制目录，扫描结果自动合并去重；路径与输出目录收进「N 个目录」面板，不再占据主页面。
- **更稳的合并与投稿**：FFmpeg 无损合并、并发预留、覆盖回滚、定时合并、CDP / 浏览器扩展双投稿引擎，以及可见范围未确认不投稿等安全约束。
- **可维护性**：每日故障报告自动脱敏落盘，应用异常 / 卡顿 / 未正常退出会在首页出现健康通知，可一键复制报告交给 AI 排查；仓库内置 `AGENTS.md`、`CODEMAP.md`、MCP 只读探针与定向测试脚本。
- **设置习惯不变**：原有设置面板与配置项保持原样，旧版单目录 / 双目录配置自动兼容迁移。

---

## 核心功能

| 模块 | 能力 |
|---|---|
| **扫描与分组** | 多输入目录同时扫描、去重合并；按文件名日期 + 标题 + 间隔阈值归组（兼容 `_PART00X`）；自动排除录制中的分组；按场次精确标记「已合并」 |
| **视频合并** | FFmpeg `stream copy` 不重编码；多分组并行（1–4，默认 3）；磁盘空间预检与并发预留；覆盖已有文件走原子替换 + 失败回滚；支持取消任务与重名确认 |
| **自动清理** | **默认关闭**，需显式开启；每 24 小时把超过保留天数（默认 7 天）的分段 / 合并产物**移到回收站**（可还原），录制中与合并中的文件绝不清理 |
| **定时自动合并** | 默认关闭，设定 `HH:mm` 后每天只合并**昨天**的场次；支持关机错过时间后补跑、忙碌重试与执行记录防重复 |
| **B 站投稿** | **CDP**（主进程接管 Chrome/Edge 自动填表、双比例封面、按序投稿，推荐）与 **extension**（Chrome MV3 扩展，兼容方案）两种引擎；可见范围未确认选中不投 |
| **手机控制面板** | 同一 WiFi 下手机浏览器访问（默认端口 9820）；密码 scrypt 哈希存储、随机会话 Cookie 鉴权；远程改配置仅放行白名单项；发起合并有二次确认 |
| **内置录播工作区** | 左侧「录播」页（原生界面）：房间管理（录制/停止/切割/监控开关、筛选、页内直播与跟录预览）、录像回放（按主播分类、页内预览、分页）、录播设置（服务与临时推流会话）；「监控室」为独立窗口，支持 2×2 / 3×3 / 4×4 网格与每房间 1×2、1×3 等跨度；快捷添加直播间可粘贴分享文案或批量房间号。录制引擎为内置无头服务（随 App 后台常驻，无需另开 biliLive-tools），关闭 App 不结束录制 |
| **健康通知与诊断** | 首页自动提示当天异常数量与最近一次摘要，支持复制脱敏报告给 AI 或导出 Markdown；覆盖未捕获异常、窗口无响应、渲染卡顿、进程崩溃、异常退出 |
| **其他** | 分组排除 / 恢复、浅色 / 深色主题、关窗最小化到托盘、合并 / 投稿进行中退出确认、单实例锁防止双开抢端口 |

### 输出命名与输入格式

- 扫描文件名格式：`YYYY-MM-DD HH-MM-SS-xxx 标题.flv`（或 `YYYY-MM-DD_标题.flv` 等含日期的命名，详见 `parseFileName` 单测）。
- 合并输出基础名统一为 **`标题_YYYY-MM-DD_HHMMSS`**（`startTimestamp` 有效时附时分秒），例如 `某主播的直播_2026-10-29_192044.mp4`；自动清洗 Windows 非法字符、超长截断，重名追加 `-2` / `-3`。

---

## 安装与运行

### 直接安装（推荐）

1. 打开 [Releases](https://github.com/HoarfrostKimi/Video-Merger/releases/latest)，下载最新 `video-merger-2.0.0-setup.exe`。
2. 双击安装，可选安装目录；从开始菜单或桌面图标启动。
3. 首次打开后，在「待合并场次」右上角点击 **N 个目录**，添加你的录播目录（可同时添加 B 站、抖音等多个目录）并设置输出目录。

### 从源码开发

> 开发环境要求 **Node.js ≥ 22.19**（见 `package.json` 的 `engines.node`；测试用的 jsdom 31 依赖的 undici 8 需要该版本，低版本会在加载 jsdom 时直接报错）。

```bash
git clone https://github.com/HoarfrostKimi/Video-Merger.git
cd Video-Merger
npm install
npm run dev          # 开发模式（electron-vite HMR）
```

- 开发模式配置在 `项目目录/user-data/config.json`；安装版配置在 `%APPDATA%\video-merger\config.json`。
- 配置损坏时自动备份为 `config.json.corrupt-*.bak` 并拒绝覆盖写入，保护现场。
- 打包安装程序：`npm run dist`，产物为 `dist/video-merger-<version>-setup.exe`（版本号自动取 `package.json`）。也可用根目录 `build.bat`（Windows）或 `./build.sh` 一键打包。

> **纯本地打包**：`electron-builder.yml` 已设 `publish: null`，`npm run dist` 只在本地生成安装包，不会自动向 GitHub 上传 Release 或索要 token。`npm run release` 默认只做本地提交与标签，显式传入 `-- --push` 才会推送。

---

## 使用指南

### 多目录扫描与合并

1. 在「待合并场次」卡片右上角点击 **N 个目录**，在扫描范围面板中添加 / 修改输入目录和输出目录。
2. 点击「扫描视频」，应用按场次归组并过滤正在录制的分组。
3. 勾选需要合并的场次，点击右下角 Dock 的 **合并** 按钮；合并过程显示实时进度，可随时取消。

### B 站投稿

**引擎一：CDP（推荐）**

1. 设置里把「投稿引擎」选为 **CDP**，可填 Chrome/Edge 路径（留空自动探测）和调试端口（默认 9333）。
2. 首次会在 App 自己的 `bili-profile` 里打开浏览器，扫码登录一次 B 站即可（登录态保留在独立 profile）。
3. 在「已合并且可投稿」列表勾选文件并点击「投稿」；主进程通过真实 file chooser 传入视频，填写标题 / 创作声明 / 可见范围 / 4:3 与 16:9 封面后提交。

**引擎二：浏览器扩展（extension）**

1. 构建扩展：`npm run build:extension`。
2. 打开 `chrome://extensions`（或 `edge://extensions`）→ 开启「开发者模式」→「加载已解压的扩展程序」→ 选择 `bilibili-extension` 目录。
   以后每次更新扩展代码或 `dist/content.js`，都要回到这里点「重新加载」，并确认页面右上角面板标题显示最新版本。
3. 应用内选择扩展引擎并开启「插件联动」；投稿时启动本地文件服务并打开带 `autoFiles` 参数的投稿页，扩展校验来源令牌后逐文件下载上传，全部成功才回传一次性完成信号。

> 扩展权限仅 `storage`、`clipboardWrite` 与 `http://127.0.0.1/*`；配置存隔离的 `chrome.storage.local`。若出现 B 站风控验证码，脚本会暂停等待手动验证（最多 10 分钟）。投稿页建议保持可见，后台 / 最小化标签页会被浏览器节流。

### 录播工作区（内置）

左侧切到「录播」即可管理直播间与录像（内置录制引擎会随 App 在后台自动拉起，首次启动会从旧 biliLive-tools 配置一次性导入房间与录制设置；关闭 App 不会结束录制）。

1. 「房间管理」查看直播间卡片、开播 / 录制状态和实时码率，支持开始 / 停止录制、切割分段、切换监控与页内直播 / 跟录预览。
2. 「录像回放」按主播分类查看录制场次与合并成品，点击卡片在页内预览。
3. 「打开监控室」在新窗口打开多画面监播墙，可在「管理」里调整网格大小和每个房间的跨度。
4. 录制目录与合并成品目录沿用工作台的输入 / 输出目录，不需要在录播里再配一遍。

### 手机端控制

设置 → 手机控制面板 → 打开并设置密码（默认端口 9820），手机连同一 WiFi 打开应用显示的 `http://<电脑IP>:9820`。

- 密码以 scrypt 哈希落盘，登录后用随机会话 Cookie 鉴权（App 重启后需重登一次）。
- 手机端可改配置仅限安全白名单 7 项；发起合并有确认弹窗。

### 主要设置项

| 设置 | 默认值 | 说明 |
|---|---|---|
| 输入目录 `inputFolders` | — | 支持任意多个目录，兼容旧版 `inputFolder` / `inputFolder2` |
| 合并时间间隔阈值 `maxIntervalHours` | 2.5 小时（0.5–12） | 同组分段最大间隔 |
| 并行合并数 `concurrency` | 3（1–4） | 并行合并组数 |
| 自动打开输出文件夹 `autoOpenFolder` | 开 | 合并完成后弹出目录 |
| 自动打开投稿页 `autoOpenWebsite` | 开 | 合并完成后打开投稿页 |
| 投稿后自动关闭浏览器 `autoCloseBrowser` | 关 | 仅扩展方案生效（CDP 下禁用） |
| 插件联动 `pluginLinkage` | 关 | 仅扩展方案生效（CDP 下禁用） |
| 后台运行 `runInBackground` | 关 | 关窗最小化到托盘 |
| 自动清理 `autoCleanEnabled` | **关** | 开启后超期文件移入回收站，保留天数 `autoCleanDays` 默认 7 |
| 定时自动合并 `autoMergeEnabled` | 关 | 默认时间 `03:00`，只处理昨天的场次 |
| 手机控制面板 `controlEnabled` / `controlPort` | 9820 端口 | 保存后热重启生效，无需重启 App |

---

## 可维护性与 AI 协作

这个项目从 2.0 开始为「把报错交给 AI，让 AI 快速定位并修复」做了专门设计：

- **首页健康通知**：当天有异常、卡顿或上次异常退出时，首页顶部自动出现琥珀色通知卡，展示异常数量与最近摘要；支持「复制报告给 AI」「导出」。
- **每日故障报告**：自动脱敏（密码 / token / cookie / SESSDATA 等）后写入：
  - 开发版：`user-data/diagnostics/daily/YYYY-MM-DD.md`
  - 安装版：`%APPDATA%\video-merger\diagnostics\daily\YYYY-MM-DD.md`
  - 命令行查看最新报告：`npm run maintenance:report`（也可追加日期 `-- 2026-12-30`）。
- **主进程运行日志**：扫描、合并、定时任务、录播子进程等主进程输出脱敏后按天写入日志文件，单文件 5 MB 轮转、保留 7 天：
  - 开发版：`user-data/logs/app-YYYY-MM-DD.log`
  - 安装版：`%APPDATA%\video-merger\logs\app-YYYY-MM-DD.log`
  - 命令行查看尾部：`npm run logs:app`（可追加日期与行数，如 `-- 2026-12-31 200`）。
- **给 AI 的入口**：
  - [`AGENTS.md`](./AGENTS.md)：维护规则、架构边界、安全红线、自助工作流与常见坑；
  - [`docs/AI-ONBOARDING.md`](./docs/AI-ONBOARDING.md)：核心数据流与「想改什么去哪改」速查；
  - [`CODEMAP.md`](./CODEMAP.md)：自动生成的符号 / 文件地图；
  - 网页端 AI 看不到本地文件时：`npm run ai:context -- --out 桌面路径.md` 生成自包含交接包；
  - 支持 MCP 的客户端可直接读取仓库根目录 `.mcp.json`（`npm run mcp:server`），提供只读代码地图查询、定向测试、文档读取、CDP 日志读取和 B 站 DOM 只读探针。

> 应用负责采集、脱敏、生成报告与首页提醒；真正的代码修改由你把报告交给 AI 后，按 `AGENTS.md` 的流程执行并跑门禁。AI 修改代码后仍必须通过 `npm run check:all`。

---

## 开发命令与质量门禁

| 命令 | 作用 |
|---|---|
| `npm run dev` | 开发模式（热更新） |
| `npm run check:all` | 一站式本地自检：扩展 dist、文档、依赖边界、双 strict tsc、全量 Vitest、生产构建 7 道门禁 |
| `npm test` | 全量 Vitest + 扩展 `dist/content.js` 一致性 + 文档检查 + 架构边界检查 |
| `npm run typecheck` | 两套 `strict: true` `tsc --noEmit` |
| `npm run build` | electron-vite 构建（`out/main`、`out/preload`、`out/renderer`，生产构建注入严格 CSP） |
| `npm run build:extension` / `npm run check:extension` | 构建 / 校验扩展单文件产物 |
| `npm run pack` / `npm run dist` | 打免安装目录 / NSIS 安装程序 |
| `npm run verify:pack` | 校验安装包 asar 白名单、外部依赖与注入的构建 commit |
| `npm run update:local` | 本地构建 → 关闭旧 App → 静默安装 → 重启新版 |
| `npm run release` | 纯本地发版：门禁 → 递增版本 → 归档 CHANGELOG → 本地 commit/tag（默认不 push） |
| `npm run change -- 修复 "说明"` | 写入 `CHANGELOG.md` 的 `[Unreleased]` |
| `npm run map` | 重新生成 `CODEMAP.md` |
| `npm run maintenance:report` | 查看最新每日故障报告 |
| `npm run logs:app` | 查看主进程运行日志尾部（可追加日期与行数） |

提交代码前请跑通 `npm run check:all`，不要用 `--no-verify` 绕过检查；一次提交只包含一个主题的变更，并同步维护 `CHANGELOG.md`。

---

## 项目结构（摘要）

```text
src/
├── main/                 # Electron 主进程：扫描/合并/清理/自动合并/文件服务/手机控制服务
│   ├── diagnosticsStore.ts   # 每日故障报告、脱敏、异常退出检测
│   ├── appLogger.ts          # 主进程运行日志：console 镜像落盘、脱敏、按天/大小轮转
│   ├── ipc/diagnosticsIpc.ts # 诊断相关 IPC
│   └── biliUploader/         # CDP 投稿引擎
├── preload/              # contextBridge 仅暴露受控 window.api
├── renderer/src/         # React 界面（Aurora Glass 工作台、设置抽屉、健康通知等）
└── shared/               # 主进程与渲染进程共享的纯逻辑
bilibili-extension/       # Chrome MV3 扩展（独立 bundle，源码 + dist/content.js）
scripts/                  # 门禁、打包、发版、MCP、AI 交接包、每日报告脚本
tests/                    # Vitest 单元 / 集成 / DOM 快照回放测试
docs/                     # AI-ONBOARDING、界面截图
AGENTS.md / CODEMAP.md    # AI 维护规则与代码地图
```

更完整的职责地图见 [`CODEMAP.md`](./CODEMAP.md)。

## 技术栈

Electron 33 · React 18（Hooks 状态管理） · TypeScript 5（strict） · electron-vite 2 / Vite 5 · Ant Design 5 · FFmpeg（内嵌 `@ffmpeg-installer/ffmpeg` + `fluent-ffmpeg`） · `ws`（CDP WebSocket） · Vitest 4 · electron-builder 25（NSIS）

## 更新日志与许可证

- 版本变更见 [`CHANGELOG.md`](./CHANGELOG.md) 与 [GitHub Releases](https://github.com/HoarfrostKimi/Video-Merger/releases)。
- 许可证：[MIT](./LICENSE)