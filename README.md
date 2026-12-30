# Video Merger · 视频合并工具

基于 **Electron 33 + React 18 + TypeScript（strict）+ Ant Design 5** 的桌面应用：把直播录制软件（录播姬、BililiveRecorder 等）产出的 FLV 分段按场次分组，用 FFmpeg `stream copy` 无损合并成 MP4，支持定时自动合并、手机局域网控制面板和 B 站自动投稿。

> **把项目交给 AI 维护 / 开发**：本地 AI 直接读本仓库 [`AGENTS.md`](./AGENTS.md)（统一维护入口与自助工作流）与 [`docs/AI-ONBOARDING.md`](./docs/AI-ONBOARDING.md)（核心数据流与「想改什么去哪改」速查）；扩展细节看 [`bilibili-extension/README.md`](./bilibili-extension/README.md)。如果是发给网页端 AI（看不到本地文件），运行 `npm run ai:context -- --out 桌面路径.md` 生成一个自包含交接文件直接发给对方即可，无需人工整理。

---

## 功能一览

| 模块 | 能力 |
|---|---|
| **扫描与分组** | 支持同时扫两个输入目录、去重合并；按文件名日期 + 标题 + 间隔阈值归组（兼容 `_PART00X`）；自动排除正在录制中的分组；按场次精确标记「已合并」 |
| **视频合并** | FFmpeg `stream copy` 不重编码；多分组并行（1–4，默认 3）；磁盘空间预检与并发预留；覆盖已有文件走原子替换 + 失败回滚；支持取消合并任务；重名弹确认 |
| **自动清理** | **默认关闭**，需手动显式开启；每 24 小时把超过保留天数（默认 7 天）的分段/合并产物**移到回收站**（可还原），录制中与合并中的文件绝不清理 |
| **定时自动合并** | 默认关闭，设定 `HH:mm` 后每天只合并**昨天**的场次；支持关机错过时间后开机补跑、忙碌重试与执行记录防重复 |
| **B 站投稿** | 两种引擎（设置里切换）：**CDP**（主进程接管 Chrome/Edge 自动填表、双比例封面、按序投稿，推荐）与 **extension**（配合 Chrome MV3 扩展上传，兼容方案）；可见范围默认「仅自己可见」，未确认选中不投 |
| **手机控制面板** | 同一 WiFi 下手机浏览器访问（默认端口 9820）。密码用 scrypt 哈希存储、登录发随机会话 Cookie；远程改配置仅限白名单项（时间间隔、并发、插件联动、自动打开/后台开关）；合并有二次确认 |
| **其他** | 分组排除/恢复（按精确场次 key）、深色模式、关窗最小化到托盘（合并/投稿进行中退出会询问确认）、单实例锁防止双开抢端口和重复任务 |

### 输出命名与分组输入格式

- 扫描文件名格式：`YYYY-MM-DD HH-MM-SS-xxx 标题.flv`（或 `YYYY-MM-DD_标题.flv` 等含日期的命名，详见 `parseFileName` 单测）。
- 合并输出基础名统一为 **`标题_YYYY-MM-DD_HHMMSS`**（`startTimestamp` 有效时附时分秒），例如 `某主播的直播_2026-10-29_192044.mp4`，清洗 Windows 非法字符且超长截断，重名自动加 `-2` / `-3`。

---

## 安装与运行

### 直接安装（Windows 10 / 11）

安装包已内置 Chromium 与 FFmpeg，无需另装：

```bash
npm run dist
# 产物：dist/video-merger-1.0.0-setup.exe（版本号自动取 package.json）
```

双击安装（可选安装目录），从开始菜单或桌面图标启动。也可以用根目录的 `build.bat`（Windows，UTF-8 BOM + 动态版本）或 `./build.sh`（Git Bash / Linux / macOS）一键打包。

> **纯本地打包与维护**：`npm run dist` 走纯本地打包脚本 `scripts/build-dist.mjs`，`electron-builder.yml` 已设 `publish: null` 禁用一切自动发布——无论外部环境变量如何，打包都只在本地生成文件，**不会向 GitHub 上传 Release 或索要 token**。日常开发发版也默认只本地提交（`npm run release`），不推远端。

### 从源码开发

```bash
npm install
npm run dev          # 开发模式（electron-vite HMR）
```

- 开发模式配置在 `项目目录/user-data/config.json`；安装版配置在 `%APPDATA%\video-merger\config.json`。
- 配置损坏时会自动备份为 `config.json.corrupt-*.bak` 并拒绝覆盖写入，保护现场。

---

## B 站投稿使用说明

### 引擎一：CDP（推荐）

1. 设置里把「投稿引擎」选为 **CDP**，可填 Chrome/Edge 路径（留空自动探测）和调试端口（默认 9333）。
2. 首次会在 App 自己的 `bili-profile` 里打开浏览器，扫码登录一次 B 站即可（登录态保留在独立 profile）。
3. 勾选已合并文件点「投稿」，主进程通过真 file chooser 传视频、填标题/创作声明/可见范围/4:3 与 16:9 封面后提交。

### 引擎二：浏览器扩展（extension）

1. 构建扩展（首次或拉取更新后）：

   ```bash
   npm run build:extension
   ```

2. 打开 Chrome / Edge 的 `chrome://extensions`（或 `edge://extensions`）→ 开「开发者模式」→「加载已解压的扩展程序」→ 选择 `bilibili-extension` 目录。
   **以后每次更新扩展代码或 `dist/content.js`，都要到这里点「重新加载」**，并确认页面右上角面板标题显示最新版本标记（如 `v8`）。
3. 应用内选扩展引擎并开启「插件联动」，投稿时会启动本地文件服务并打开带 `autoFiles` 参数的投稿页；扩展校验 URL 来源令牌后逐文件下载上传，全部成功才回传一次性完成信号。

> 扩展权限：`storage`、`clipboardWrite` 与 `host_permissions: http://127.0.0.1/*`，配置存隔离的 `chrome.storage.local`。若出现 B 站风控验证码，脚本会暂停等你手动验证（最多 10 分钟）。投稿页建议保持可见，后台/最小化标签页会被浏览器节流。

---

## 手机端控制

设置 → 手机控制面板 → 打开并设密码（默认端口 9820），手机连同一 WiFi 打开应用显示的 `http://<电脑IP>:9820`。

- 密码以 scrypt 哈希落盘，登录后用随机会话 Cookie 鉴权（App 重启后需重登一次）。
- 能在手机端改的配置仅限安全白名单 7 项；发起合并有确认弹窗。

---

## 主要设置项

| 设置 | 默认值 | 说明 |
|---|---|---|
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

## 开发命令与质量门禁

| 命令 | 作用 |
|---|---|
| `npm run dev` | 开发模式（热更新） |
| `npm test` | 全量 Vitest 单测 + 扩展 `dist/content.js` 与源码一致性检查 |
| `npm run test:unit` | 只跑 Vitest |
| `npm run typecheck` | 两套 `strict: true` `tsc --noEmit` |
| `npm run build` | electron-vite 构建（`out/main`、`out/preload`、`out/renderer`，生产构建自动注入严格 CSP） |
| `npm run build:extension` / `npm run check:extension` | 构建 / 校验扩展单文件产物 |
| `npm run pack` / `npm run dist` | 打免安装目录 / NSIS 安装程序 |

提交代码前请跑通 `npm test`、`npm run typecheck`、`npm run build`，不要用 `--no-verify` 绕过检查，一次提交只包含一个主题的变更。

---

## 技术栈

Electron 33 · React 18（Hooks 状态管理） · TypeScript 5（strict） · electron-vite 2 / Vite 5 · Ant Design 5 · FFmpeg（内嵌 `@ffmpeg-installer/ffmpeg` + `fluent-ffmpeg`） · `ws`（CDP WebSocket） · Vitest 4 · electron-builder 25（NSIS）

## 许可证

MIT
