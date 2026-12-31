# Change: Cross-Host Dispatch MVP (`bot_dispatch_agent(serverId)` + `bots.sqlite` v20 + Fail-Closed Security Gates)

## Why

当前 `bot_dispatch_agent`（`server/bot-tools.ts:1328`、`server/dispatch-executor.ts`）仅支持本机守护进程内的工作区与 Agent，且 `docs/host-runtime-deltas.md` 已确认 `paseo.agents.ref(agentId)` 只能寻址本机进程。当 Bot 需要调度远端已连接 Paseo Host（如算力节点 `ez-dev1`、`ez-dev2`）上的工作区执行任务时，只能退回原生 `create_agent(serverId)`，导致：

1. 绕过 `team-collab` 的项目白名单、无人值守模式护栏、叶子防套娃护栏与凭证隔离；
2. 无法在本机 `bot_dispatches` / `bot_tasks` / `bot_task_links` / `usage.sqlite` 审计链中持续追踪远端派发，也无法接入 `SCORE:` 专家配方回写与 Hub 上报；
3. 远端 Agent 不会触发本机 `agent.turn.after` / `agent.close.after` 钩子，若直接依赖本机 `sweepOrphanRunningDispatches` 会误把远端 Agent 当作本机失踪并提前关闭，或因 `subscribe_agent` 快照缺失误判 `settled`。

本 MVP 复用现网已验证的 `paseo.hosts.client(serverId)`（`server/cross-host-handoff.ts:3812`）与插件 RPC 探测模式，把受控跨 Host 派发收敛进 `bot_dispatch_agent`，并以严格 `fail-closed` 安全边界和远端终态核验保证正确性。

## What Changes

- **`bots.sqlite` Schema 升级至 `v20`（避撞并发 `v19`）**：
  - 在 `bot_dispatches` 新增 2 个可空列：`target_server_id TEXT`（`NULL` 视为本机）与 `origin_server_id TEXT`（记录发起侧 `hostId`），以及稀疏部分索引 `idx_bot_dispatches_remote_running`。
  - 采用双路径幂等迁移（`CREATE TABLE` + `PRAGMA table_info(bot_dispatches)` + `ALTER TABLE`），保留 WAL 安全热备份（`bots.sqlite.pre-v20-<stamp>.bak`，`0o600`）与 `bot_memory_fts`（`tokenize='trigram'`）。
  - **并发避撞与合入顺序**：在途分支 `feat/cc-v3-backend-writes` 已占用 `BOT_MEMORY_SCHEMA_VERSION = 19`（`bot_tasks.icon_key`）。本变更直接选用 `BOT_MEMORY_SCHEMA_VERSION = 20`，且绝不操作 `bot_tasks.icon_key`。**推荐合入顺序：`CC v3 PR-2 (v19)` 先合 `main`，本 PR `(v20)` 后合 `main`**；同时支持 `v18 -> v20` 直升与 `v19 -> v20` 增量升级。
- **`bot_dispatch_agent` 扩展契约**：
  - 新增可选参数 `serverId`（以及破坏性/写操作二次确认回显校验）。省略或传入本机 `hostId` 时完全保持现有本机行为。
  - 指定远端 `serverId` 时通过 `paseo.hosts.client(serverId)`（`try/finally` 释放 `remoteClient.dispose()`）检查远端工作区/Agent、强制施加叶子与模式护栏、创建或追单远端受控子 Agent，并回写本机 `bot_dispatches`、`bot_tasks`、`bot_task_links`（`host_id = serverId`）、`usage.sqlite` 审计事件与既有 `SCORE:` 评分回写链。
  - 明确参数透传白名单与禁传黑名单（禁止透传 `lazyToolConfig`、本机动态 `ModelRouter` 路由池参数、本机 `paseo.parent-agent-id`、任何凭证环境变量与特权标签）。
- **四层 `fail-closed` 安全与故障门禁**：
  1. **复合 `(serverId, projectKey)` 白名单**：在 `BotGuardrailsSchema` 新增可空/默认空数组字段 `allowedRemoteProjectKeys`（格式 `<serverId>:<projectKey>`，禁用通配符 `*`），未显式声明一律 `deny`；远端托管 Team Bot 工作区/Agent 一律 `deny`。
  2. **跨用户/跨租户隔离**：派发前通过远端只读插件 RPC（`team_collab.dispatch.remote_authz_probe.request`）核验发起者 `originMemberId`（来自 `triggeredByMemberId ?? liveBot.ownerMemberId`）是否具有远端 `roster.json` 明确映射或一致的 Hub `shared_group_id` 授权；未授权、远端插件不可达或工作区属其他未授权成员一律 `fail-closed` 阻断，严禁借用对端 `ownerMemberId`。
  3. **零凭证外泄边界**：禁止向远端透传 `TEAM_COLLAB_CRED_SOCK`、`TEAM_COLLAB_CRED_IPC_TOKEN`、本地 `.sock` 路径或任何明文 Token/Secret（覆盖 `env`、`prompt`、`systemPrompt`、`title`、`labels`）。
  4. **远端终态核验与防误判**：隔离本机 `sweepOrphanRunningDispatches`（跳过 `targetServerId != null` 行），由独立 `RemoteDispatchReconciler` 追踪远端运行态；不盲信 `subscribe_agent` 或断链快照产生的保守 `settled`，必须回查远端 `agents.ref(targetAgentId).refresh()` 与合规 tail timeline（严禁对 `closed`/`null` 状态调用 `timeline.refetch`）后才落 `completed`，不可达或超时保留重试并最终落 `failed`（带 `[remote_state_unknown]` 标记），绝不伪造 `completed`。
  5. **跨 Host 写/破坏性动作门禁**：涉及远端写能力或破坏性动作时强制 `confirmed: true` + 显式回显 `serverId` + 记录审计日志。

## Out of Scope (Non-Goals)

- 不做跨 Host `team_bot_delegate`（不跨主机委派给远端 Team Bot，也不允许向远端托管 Bot 工作区派发）。
- 不做跨 Host `renameWorkspace`、`killAgent`、远端 `list_models` 拉取，也不在远端跑本机 `ModelRouter` 动态选模或跨主机首字节 `routingFailover`。
- 不搭建 CoDevAI-Hub 反向代理或自建网络隧道，完全复用 Paseo 原生 `paseo.hosts.client(serverId)` 通道。
- 不修改 Paseo 宿主 `hosts.json` 或任何宿主配置文件。
- 不做跨 Host UDS 凭证代理、Gitea/Hub JWT 跨机代签或远程同步 `secrets.json`。
- 不改动前端 UI / Sidebar / Workbench 视图（MVP Phase A 仅覆盖后端运行时、契约、迁移与自动化测试）。
