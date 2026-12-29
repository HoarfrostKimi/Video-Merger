# AI 维护统一入口

请阅读并遵循仓库根目录 [`AGENTS.md`](../AGENTS.md)（所有架构地图、安全红线、门禁命令与自助工作流均以它为准）。

- 改代码必须在 `CHANGELOG.md` 的 `[Unreleased]` 同步记录（推荐 `npm run change -- 修复 "..."`）。
- 改完运行 `npm run check:all` 自检；涉及扩展 `src/` 修改须先 `npm run build:extension`。
