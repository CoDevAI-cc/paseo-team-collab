# 任务清单

- [x] 新增纯内存 `server/hub-lease-broker.ts`（对齐 Task B 契约、缓存键隔离、提前续期、single-flight、非阻塞 202 后台轮询、吊销/销毁、脱敏状态摘要）。
- [x] 在 `server/bot-runtime.ts`（`handleAgentOpenBefore`、`deleteBot`、`detachHubBinding`）与 `index.server.ts`（构造与 cleanup）挂载 `HubLeaseBroker`，不改动任何 `client/` 文件。
- [x] 更新 `docs/team-bots-2026-architecture.md`、`docs/guide.md`、`docs/guide.zh-CN.md` 并完成 OpenSpec 规格文档。
- [x] 新增 `tests/hub-lease-broker.test.ts` 覆盖零落盘、快速跳过、原点校验、隔离、single-flight、续期、202 轮询与销毁、降级矩阵及 `agent.open.before` 集成。
- [x] 运行 `openspec validate hub-lease-broker --strict`、`openspec archive hub-lease-broker -y --skip-specs`、`npm run format:changed` 与 `npm run check:agent`。
