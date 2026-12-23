# 提案：纯内存态 HubLeaseBroker 与 `agent.open.before` 注入（Phase 2B）

> 在 `paseo-team-collab` 新增零落盘的内存态 `HubLeaseBroker`，在 `agent.open.before` 阶段按需向已合入的 CoDevAI-Hub Task B 接口（`8e5190c7`）申请短期 Ephemeral Key，仅向同源 Hub HTTP/SSE MCP 服务器注入 `Authorization: Bearer <token>` 请求头，并在降级场景下保持本地能力可用。

## 1. 背景与目标

- CoDevAI-Hub Task B 已提供 3 个 env-daemon 短期凭据接口（`POST .../ephemeral-keys`、`GET .../ephemeral-keys/:approvalId?wait=0..25`、`DELETE .../ephemeral-keys/:leaseId`）。
- 宿主机仅持有弱设备凭据 `cdah_env_*`（经 `loadHubCredentials()` 惰性读取），不应把 Hub 短期 Token 写入配置文件、数据库、日志或系统提示词。
- 本变更在不改动任何 `client/` 文件与贡献点 ID 的前提下，完成纯内存租赁管理、`agent.open.before` 注入与优雅降级、生命周期吊销及单测/集成测试。

## 2. 变更范围

- **新增 `server/hub-lease-broker.ts`**：纯内存 Map 维护活跃 Lease、待审批记录、并发 single-flight 请求、轮询控制器与脱敏状态摘要；不导入 `node:fs`，严格按 `hubUrl|envId|botId|memberId|sortedScopes` 隔离缓存，禁止申请 `"hub_control"`，校验 `hubBinding.hubUrl === creds.hubUrl` 与 `envId` 一致性。
- **挂载 `server/bot-runtime.ts` 与 `index.server.ts`**：在 `handleAgentOpenBefore` 对非内部/非历史且已绑定并需要 `knowledge`/`memory` 作用域的 Bot 按需领票；活跃态仅克隆并向同源 Hub HTTP/SSE MCP 注入 `Authorization` 头；降级态不抛错不阻塞，仅在允许提示词时追加一行脱敏 `[Hub Lease Status]` 说明；在 `deleteBot`、`detachHubBinding` 与插件清理钩子中触发 `revokeBotLeases`/`dispose`。
- **文档与测试**：补充 `docs/team-bots-2026-architecture.md`、`docs/guide.md`、`docs/guide.zh-CN.md` 事实说明与 `tests/hub-lease-broker.test.ts` 全链路测试。

## 3. 不做清单

- 不改动任何 `client/`、`index.client.tsx` 文件，不新增客户端贡献点 ID 或未要求的 RPC。
- 不将 Lease、`ephemeral_token` 或 `cdah_env_*` 写入 `secrets.json`、`bots-registry.json`、SQLite、临时文件或日志。
- 不允许申请或透传 `"hub_control"` scope。
- 不把短期 Token 注入 `appendSystemPrompt`、`env`、第三方 MCP 或 `stdio` MCP。
- 不修改 Hub 仓库代码，不升级 `package.json` 版本号。
