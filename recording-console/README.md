# 录播控制台（内置模块）

这是视频合并 App 内置的录播监控服务，同时保留独立运行能力。它给 **biliLive-tools** 提供直播状态、录像回放、快捷添加直播间和合并入口；桌面端的界面已是 App 内的原生 React「录播」工作区（`src/renderer/src/components/RecordingConsoleView.tsx` 与 `components/recording/*`，监控室为独立窗口），本模块只提供 `/api` 与 `/media`（只监听回环随机端口），`public/` 前端与 `?embed=1` 内嵌布局已移除。

- 桌面托管模式：主进程生成 `userData/recording-console/config.json`，录制目录/输出目录跟随合并 App，缓存写 `userData/recording-console/cache`
- 独立运行：`http://<电脑IP>:8080`（下方说明仍适用于独立/手机访问）
- 合并面板免登录转发：`http://<电脑IP>:8081`（独立模式同进程自动启动；桌面托管模式关闭）
- 零 npm 依赖，只要本机有 Node 20+ 即可运行

---

## 一、功能

### 1. 直播页
- 总览卡：正在直播 / 正在录制 / 今日场次 / 磁盘剩余，磁盘占用条、库存场次与体积、合并面板状态
- 每个直播间一张卡：头像、平台、标题、**已播时长（直播中实时跳秒）**、录制进度（时长 + 体积）、状态徽标
- 一键操作：看直播（实时流）、开始/停止录制、切割、暂停/开启监控、备注、删除
- 设置页「立即刷新」和手机下拉刷新可立即拉最新数据（默认 5 秒自动刷新）
- **快捷添加直播间**：右下角悬浮「+」按钮（或顶部搜索框旁的添加入口）
  - 先选平台（抖音 / B站 / 虎牙 / 斗鱼），再填**纯房间号** → 「识别」→ 显示主播名/头像、是否已在列表
  - 房间号一行一个可批量添加，不用贴链接；平台选择会记住，下次打开还是上次选的
  - 可选：自动监控（开播自动录）、备注
  - 也支持直接贴直播间地址或分享文案（填了链接就按链接识别）
  - 识别走的是 biliLive-tools 桌面端自带的解析接口，所以抖音/虎牙/B站/斗鱼/小红书等它认识的都能用

### 2. 视频页（回放）
- 一场直播只占一张卡：断流重连会另起文件（名字里的时间戳变了，看着像一堆「一分钟」的小片段），扫描时先按 `live_id` 把同一场收拢，没有历史时退回「同主播 + 时间挨着 + 标题一致」近似归并
- 每场显示：封面（自动抽帧）、主播、开播时间、时长（从开播到下播的跨度）、有效录制时长（扣掉断流的空档）、体积、段数、是否正在录制
- 用内置录制引擎的录制历史把场次对上 **具体那场直播**：显示直播 ID、开播时间
- 筛选：按主播、按关键词、按类型（已合并 / 未合并）、只看正在录制的
- 点开播放器：
  - **播放**：把这一场的所有分段无损拼成 MP4（`-c copy` 转封装，不重编码）后播放，支持拖进度（Range）
  - **实时直播**（正在直播时）：直接看直播间当前画面，HLS 分片，2~4 秒出画面
  - **跟录（读文件）**：正在录制的那场，跟着文件增长实时看；**录制中的场次默认走这条路**，不再等整场转 MP4
  - **下载原片** / 多段时按段下载：原始 FLV 分段下到手机（播放页可展开「这一场共 N 段」逐段看时间、体积、下载）
- 转封装结果缓存在 `cache/mp4/`，同一场只转一次；总量超过 `cache.mp4MaxBytes` 时按最久未用顺序淘汰（包括当前版本，下次播放会重新转封装）

### 3. 合并页
- **原样嵌入视频合并 App 自带的手机端面板**（分组 / 投稿 / 设置 / 扫描 / 批量合并 / 合并投稿），**App 本身没有任何改动**
- 免输密码的原理：控制台在本机 8081 端口把面板原样转发出来，转发时自动带上控制口令，并在页面最前面注入一小段脚本把口令写进 `localStorage`。
  - 为什么需要这层转发：面板自带的 `#token=` 免登录有竞态 —— 页面一加载就会轮询 `/api/status`，此时它还没拿到 token，收到 401 后会把 token 清掉并弹回登录页，所以直接打开 `http://IP:9820/#token=xxx` 也进不去。转发层把口令补上就不会再 401。
  - 想用原版面板：直接开 `http://<电脑IP>:9820/`，输 App 里设的控制密码即可。

### 4. 设置页
- 手机怎么连：列出本机所有局域网地址 + 一键复制
- 偏好：开播提醒（页面内声音 + 提示）、自动刷新、动效效果（完整 / 精简）
- 实时推流列表：当前正在转的直播/跟录任务，可单独停掉
- 关于：版本与端口说明

### 5. 额外加的
- PWA：可「添加到主屏幕」，图标已内置
- 后台自动扫描：默认 20 秒扫一次录制目录，录制历史 2 分钟同步一次
- 直播/跟录推流 90 秒没人看自动收流，不占 CPU
- 可选访问口令：`config.json` 里 `auth.token` 留空 = 局域网内免登录；填了手机端首次要输一次。认证通过后服务端会下发 HttpOnly cookie（主服务 8080 与合并反代 8081 同 host 共享），合并页无需重复输入口令

---

## 二、启动

任选一种：

| 方式 | 做法 |
| --- | --- |
| 总控台（推荐） | 双击桌面 `局域网总控台.bat` → 打开 `http://127.0.0.1:7070`，里面「录播面板」会自动拉起 |
| 直接启动 | 双击 `start-dashboard.bat`（带窗口）或 `start-silent.vbs`（无窗口） |
| 命令行 | 在本目录执行 `node server.js` |

手机访问：设置页里任一地址，例如 `http://192.168.153.1:8080`。

> 前置条件：Node.js 20+；录制引擎由视频合并 App 的 `recorder-engine` 提供（`blt.base` 指向该本地引擎）；本目录单独运行时需自行先启动引擎。

运行测试：`npm test`（部分用例需要本机 ffmpeg，没有时会自动跳过）；语法检查：`npm run check`。

---

## 三、配置（`config.json`，首次运行自动生成；可从 `config.example.json` 复制）

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `port` / `host` | 主服务端口与监听地址 | `8080` / `0.0.0.0` |
| `auth.token` | 访问口令，留空免登录 | `""` |
| `blt.base` | biliLive-tools 桌面端接口 | `http://127.0.0.1:18010` |
| `blt.appConfigPath` | 桌面端配置（用来读 passKey、ffmpeg 路径） | 自动 |
| `blt.timeoutMs` | 请求桌面端接口超时（毫秒） | `20000` |
| `recordRoots` | 录制文件根目录 | `D:\抖音`、`D:\Bilibili` |
| `mergedDir` | 合并成品目录 | `D:\抖音\合并完成视频` |
| `sessionGapMs` | 同一场直播相邻两段的最大间隔（毫秒）。拿不到 `live_id` 时，间隔小于它就并成一场；拿得到就按 `live_id` 归并 | `1800000`（30 分钟） |
| `merger.base` / `merger.configPaths` | 合并 App 面板地址 / 配置文件位置（读端口和口令） | `http://127.0.0.1:9820` |
| `mergerProxy.enabled` / `.port` | 合并面板免登录转发 | `true` / `8081` |
| `cacheDir` | 转封装 MP4、HLS 分片、封面缓存 | `./cache` |
| `cache.mp4MaxBytes` | 转封装 MP4 缓存总量上限，超了按最旧先删（0 = 不清理） | `21474836480`（20 GB） |
| `scanIntervalMs` | 扫描录制目录间隔 | `20000` |
| `historyIntervalMs` | 录制历史同步间隔（毫秒） | `120000` |
| `hls.idleTimeoutMs` | 推流空闲多久自动收 | `90000` |
| `hls.listSize` | HLS 播放列表保留的分片数 | `12` |
| `hls.segmentSeconds` | HLS 分片时长（秒） | `3` |
| `hls.maxSessions` | 同时允许的推流路数上限 | `4` |
| `hls.copyOnly` | 直播/跟录一律 `-c copy`，不重编码 | `true` |
| `hls.transcodeFallback` | copy 起流失败时是否退回 libx264 重编码（很吃 CPU） | `false` |
| `remuxConcurrency` | 同时转封装任务数 | `2` |

改完重启服务生效。配置文件损坏时会先备份为 `config.json.corrupt-<时间戳>.bak`，再用默认配置运行。

---

## 四、接口一览

| 接口 | 作用 |
| --- | --- |
| `GET /api/check-interval`（同 `/api/health`） | 健康检查，总控台用 |
| `GET /api/overview` | 总览：房间数、库存、磁盘、合并面板状态 |
| `GET /api/rooms` / `POST /api/rooms` | 房间列表 / 批量添加 |
| `POST /api/rooms/resolve` | 识别直播间地址（不添加） |
| `PUT /api/rooms/:id` / `DELETE /api/rooms/:id` | 改备注、监控开关 / 删除 |
| `POST /api/rooms/:id/start\|stop\|cut\|live` | 开始录制 / 停止 / 切割 / 取直播流 |
| `GET /api/videos` / `GET /api/videos/owners` | 视频库（按场次聚合，支持 owner/q/kind/recording/limit/offset）/ 主播列表 |
| `GET /api/videos/:id/play\|thumb` | 转封装 MP4 / 封面 |
| `POST /api/videos/:id/follow\|stop` | 跟录推流 / 停流 |
| `POST /api/rescan` | 强制重扫视频库 |
| `GET/POST /api/merger/*` | 转发合并面板接口（status / groups / scan / merge / reset / ping） |
| `GET /api/hls` / `POST /api/hls/:key/stop` | 当前推流任务 / 按 key 停止某一路推流 |
| `GET /api/config` | 本机配置与局域网地址 |
| `GET /media/mp4/:id` / `/media/raw/:id` / `/media/hls/:key/...` | 播放与下载 |
| `GET /go/merger` | 跳到合并面板（免登录；设了口令时用 `/go/merger?token=...`，认证后写 cookie） |

---

## 五、目录结构

```
lan-dashboard/
├─ server.js            主服务（/api + /media + /go/merger；无前端页面）
├─ src/
│  ├─ config.js         配置与桌面端/合并 App 配置读取
│  ├─ blt.js            biliLive-tools 18010 客户端
│  ├─ library.js        录制目录扫描、按场次聚合、对齐录制历史
│  ├─ media.js          ffprobe 探测、转封装、HLS 推流、封面、Range 传输
│  ├─ merger.js         合并面板接口转发
│  ├─ mergerProxy.js    合并面板免登录反代（8081）
│  ├─ roomMeta.js       房间最后已知头像/名字缓存（暂停监控后仍显示）
│  └─ util.js
├─ test/                node:test 回归测试（npm run test:recording）
├─ cache/               转封装 MP4、HLS 分片、封面
├─ logs/                运行日志
├─ config.json          配置（自动生成）
├─ room-meta.json       房间头像/名字缓存（自动生成）
├─ config.example.json  不含本机路径/口令的配置示例
├─ .gitignore           忽略 cache/、logs/、.backup/、config.json 等运行产物
├─ start-dashboard.bat  带窗口启动
└─ start-silent.vbs     无窗口启动
```

---

## 六、已知限制

- 直播实时流依赖 biliLive-tools 给的 FLV 拉流地址；地址过期或主播下播会停流，重新点「看直播」即可。
- 跟录模式是「读正在增长的文件」，主播刚开播头几秒可能还没数据。
- 转封装是无损拼接，如果某一段编码参数不一致，个别播放器可能音画不同步；重新点一次播放会重建缓存。
- 手机和电脑必须在同一局域网；校园网等隔离网络下可能互相访问不到。
