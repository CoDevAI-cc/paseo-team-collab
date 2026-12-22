# 技术设计：纯内存态 HubLeaseBroker

## 1. 接口契约与安全边界

- 全部请求使用 `Authorization: Bearer <cdah_env_*>`、`Accept: application/json`、`redirect: "error"`，路径参数（`approvalId`、`leaseId`）先拒绝空串、`/`、`\`、`..`、`\0` 并做 `encodeURIComponent`。
- 对齐 CoDevAI-Hub Task B（`8e5190c7`）：
  - `POST <hubUrl>/api/agent-hub/env-daemon/team-bots/ephemeral-keys`（带 `Idempotency-Key: lease_<uuid>`，长度 `<= 128`；`ttl_sec` 限制 `1..3600`；`max_cost_usd` 限制 `> 0 && <= 1000`）。
  - `GET <hubUrl>/api/agent-hub/env-daemon/team-bots/ephemeral-keys/:approvalId?wait=0..25`（解析 `issued` / `approval_pending` / `denied` / `expired` / `revoked`）。
  - `DELETE <hubUrl>/api/agent-hub/env-daemon/team-bots/ephemeral-keys/:leaseId`（best-effort 吊销，吞掉网络异常）。
- **原点与绑定校验**：发请求前校验 `normalizeHubBaseUrl(hubBinding.hubUrl) === normalizeHubBaseUrl(creds.hubUrl)`（否则返回 `HUB_URL_MISMATCH`）且 `hubBinding.envId === creds.envId`（否则返回 `HUB_ENV_MISMATCH`），绝不把 `cdah_env_*` 发往未匹配地址。
- **作用域守卫**：入参出现 `hub_control`（忽略大小写与首尾空白）立即返回 `FORBIDDEN_SCOPE`，不读凭据、不发请求。

## 2. 内存状态机与并发控制

- 全部状态仅存内存 Map：`activeLeases`、`pendingApprovals`、`inFlight`、`inFlightControllers`、`inFlightBotIds`、`pollControllers`、`pollBotIds`、`lastStatuses`（FIFO 上限 500 条，绝不含 `token` / `ephemeral_token` / `envCredential`）、`revocationVersionByKey`。
- **缓存键**：`${normalizedHubUrl}|${envId}|${botId}|${memberId}|${sortedScopes.join(",")}`，严格隔离 Bot × Member × Scope × Hub × Env。
- **提前续期**：剩余 TTL `<= Math.min(60_000, Math.floor(totalTtlMs * 0.2))` 时视为需要重领新 Lease；新 Lease 签发成功后异步 best-effort `DELETE` 被替换的旧 Lease。
- **Single-flight 去重**：同缓存键并发 `resolveLease` 共享同一次 `POST`。
- **超时控制**：`POST` 默认超时 `5_000ms`（避免阻塞 `agent.open.before`）；`GET ?wait=25` 默认超时 `30_000ms`；`DELETE` 默认超时 `5_000ms`。
- **非阻塞后台轮询**：收到 `202 approval_pending` 立即返回 `pending_approval` 并启动受限后台轮询（终态、过审批过期时间、达 `maxPollAttempts` 或 `dispose()` 即停止）。结算为 `issued` 时写入 `activeLeases` 供下回合自动使用；经 `revocationVersionByKey` 防止吊销或销毁后的过期异步响应回填缓存。
- **显式吊销与销毁**：`revokeLease(cacheKey)`、`revokeBotLeases(botId)`、`dispose()` 同步递增版本号、中断相关控制器、清空内存 Map，再对命中的活跃/待审批 `leaseId` 发起 best-effort `DELETE`。

## 3. `agent.open.before` 集成与作用域推导

- 快速跳过（零凭据读取、零网络）：未注入 broker、`purpose === "history"`、`internal === true`、`hubBinding?.state !== "attached"` 或 `requestedScopes.length === 0`。
- 作用域推导：
  - `knowledge`：`knowledgePolicy.mode` 为 `"hub"` / `"hybrid"`，或存在与绑定 `hubUrl` 同源且 `role`/id/name/path 含 `knowledge` 的 HTTP/SSE MCP。
  - `memory`：`memoryPolicy.mode` 为 `"mcp"` / `"hybrid"` 且存在与绑定 `hubUrl` 同源且 `role`/id/name/path 含 `memory` 的 HTTP/SSE MCP。
  - 永不包含 `hub_control`。
- 成员身份：`team` Bot 取 `triggeredByMemberId ?? bot.ownerMemberId`；`personal` Bot 取 `bot.ownerMemberId`。
- **活跃态注入**：仅克隆 `mcpServers` 中传输为 HTTP/SSE 且 `new URL(url).origin === boundHubOrigin` 的条目及其 `headers`，移除大小写不敏感的旧 `authorization` 后写入 `Authorization: Bearer <token>`；不修改原配置对象，不写入 `appendSystemPrompt`、`env` 或日志。
- **降级态**：`standalone`、`cluster_mode_required`、`pending_approval`、`denied`、`expired`、`offline`、`error` 均不抛错不阻塞本地工具与提示词；仅在 `allowPrompt` 为真时追加单行脱敏 `[Hub Lease Status]` 状态提示。
