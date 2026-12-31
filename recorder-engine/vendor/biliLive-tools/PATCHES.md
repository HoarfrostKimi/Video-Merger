# biliLive-tools 录制后端 vendor 说明与本地补丁台账

- 来源：GitHub fork `Softmoonlit/biliLive-tools`（master，根版本 4.3.0，对应上游 `renmu123/biliLive-tools` v4.3.0；上游原仓库已归档废弃）。
- 拷入范围：仅录制后端 `packages/liveManager`、`packages/StreamGet`、`packages/BilibiliRecorder`、`packages/DouYinRecorder`、`packages/HuYaRecorder`、`packages/DouYuRecorder`、`packages/XHSRecorder`、`packages/TikTokRecorder`、`packages/DouYinDanma`、`packages/huya-danmu` 的 `src/`（或运行所需 js）与 `package.json`，不含前端、Electron 主进程、上传/同步/AI/视频处理等模块。
- 许可：上游为 GPL-3.0（`BilibiliRecorder` 为 LGPL-3.0，`huya-danmu` 为 MIT），原 LICENSE 保留在 `vendor/biliLive-tools/LICENSE` 与 `packages/BilibiliRecorder/LICENSE`。**仅个人自用，不对外分发**；如未来分发需重新评估许可（改开源许可或进程隔离方案）。
- 专用引擎二进制：`resources/bin/BililiveRecorder.Cli.exe`（3.4.0，52MB）、`resources/bin/mesio.exe`（8.8MB）拷自本机已安装 biliLive-tools 的 `resources/bin/`；同样仅个人自用。

## 本地修改/补丁清单（升级 vendor 时必须复核）

| 位置 | 修改 | 原因 |
|---|---|---|
| `recorder-engine/src/engine.js` `attachRecorder` | 包裹每个录制器的 `checkLiveStatusAndRecord`：并发/磁盘护栏、检查失败指数退避、手动开始重置退避 | 无头引擎统一护栏与弱网保护，不改上游核心 |
| `recorder-engine/src/engine.js` `patchFfmpegDownloaderStop` | 覆写 `FFmpegDownloader.prototype.stop`：统一向 ffmpeg stdin 写 `q` 并等待进程退出再 `handleVideoCompleted()`（替代上游对 `.ts` 发 SIGINT） | App 自带 `@ffmpeg-installer` 为 2018 构建，Windows 收到 SIGINT 会直接退出不刷盘，产生 0 字节文件 |
| `recorder-engine/src/resolve.js` | 平台配置解析对齐上游 `shared/lib/recorder/config.ts`（全平台），固定关闭弹幕/封面/转 MP4/通知/webhook；`useM3U8Proxy=false` | 去掉 GUI 非录制附加功能；无头引擎不提供 m3u8 反代路由 |
| `recorder-engine/src/config.js` | `recorderType` 支持 `ffmpeg/bililive/mesio/auto`；新增 `maxConcurrentRecordings/minFreeDiskGb`；只保留录制字段 | 配置整合进 App `config.json` |
| `recorder-engine/src/engine.js` 历史/状态事件 | 去掉上游 shared/recorder 的 DB/通知/webhook/转 MP4 触发，改为 `history.jsonl` + `state.json` + 异步日志（`src/index.js`、`src/history.js`、`src/store.js`） | 去 Electron/DB 依赖，保持轻量可维护 |
| 构建别名（`scripts/build-recorder-engine.mjs`） | `undici` → npm alias `undici-node20`（undici 6.21.3）；`@bililive-tools/*` 等包名映射到 `vendor/biliLive-tools/packages/*`；banner 补 `createZstdDecompress/createZstdCompress` 兜底桩 | StreamGet 上游依赖 undici 8（需 Node 22），Electron 33 内置 Node 20；补丁保证 Node 20 可运行 |
| `BilibiliRecorder` 相关 | 不再单独裁剪弹幕（使用完整源码）；Bilibili API UA 已在 fork 源码中为 Chrome/131（如升级 vendor 发现回到 119，需要改回 131+ 避免 B 站 412） | 2026-12 实测 Chrome/119 无 cookie 访问 `room_init` 返回 412 |
| `recorder-engine/src/index.js` | 日志异步批量/保留 14 天、debug 默认丢弃（`VM_RECORDER_DEBUG=1`）；`/metrics`、`/reload`、Host 校验在 `server.js` | 性能/安全/可观测性 |
| 固定第三方依赖 | `package.json` devDependencies 固定了 vendor 运行的第三方依赖版本（axios/ejs/lodash-es/fluent-ffmpeg/undici-node20/sm-crypto 等） | 保证 esbuild 打包可复现 |

## 升级 vendor 步骤

1. 从新的上游/ fork 源码重新拷入 `packages/*/src`，保留 LICENSE 与来源 commit 记录到本文件。
2. 逐项核对上表补丁是否仍需要（尤其是 `patchFfmpegDownloaderStop`、undici 别名、B 站 UA、resolve 固定关闭附加功能）。
3. 运行 `npm run build:engine`（或 `npm run dev` 自动重建）。
4. 在 Node 22 与 Electron 33 Node 20 下分别跑 `npm run test:engine` 与引擎启动冒烟（`ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe --test recorder-engine/test/engine.test.cjs`）。
5. 更新本文件与 `docs/RECORDER_OPTIMIZATION_PLAN.md` 进度；按用户要求门禁留到最终打包时统一跑（`npm run check:all`）。
