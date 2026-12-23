# 提案：Hub 凭据惰性加载、BotHubBinding 与 sync_baseline 摘要客户端（Phase 1）

> 在 `paseo-team-collab` 落地 Hub 接入的最小本地闭环：惰性读取本机 `cdah_env_*` 凭据、为 Bot 定义增加可选无密钥绑定元数据 `hubBinding`、提供只读 `/env-daemon/team-bots/baseline` 摘要客户端与 4 个 Bot 元数据工具，缺省即退回 Standalone。

## 1. 背景与目标

依据 `docs/team-bots-2026-architecture.md` §12.1–12.3 与跨仓请求单，Hub 作为 Bot 模板层注册中心，宿主机采用方案 B（`cdah_env_*`）叠加显式 `memberId` 身份拆分。Phase 1 仅完成零 UI 的本地凭据读取、绑定元数据持久化与摘要 diff 检查，不依赖 H3a-detail 或 H3b。

## 2. 变更范围

- **凭据加载（`server/hub-credentials.ts`）**：惰性读取 `CDAH_ENV_CREDENTIAL` 或 `~/.cdah/env-credential.json`，支持 `CDAH_HUB_URL` 覆盖，严格校验前缀/ID/slug/URL；无缓存、无模块级副作用、不打印凭据（`invalid_json` 亦涵盖非缺失类读文件错误，如 `EACCES`/`EISDIR`）。
- **绑定契约（`shared/bots.ts`、`server/bot-store.ts`）**：`BotDefinitionSchema` 新增可选字段 `hubBinding`（`.optional().catch(undefined)`，`BotHubBindingSchema` 默认剥离未知键）；`BotStore` 新增 `patchBot` 支持并发安全的局部更新。
- **摘要客户端（`server/hub-baseline-client.ts`）**：实现 `fetchTeamBotsBaseline`（`Authorization: Bearer <envCredential>`、`redirect: "error"`、前向透传 `?memberId=`——注：Hub 当前实现尚未读取该参数、仍按 `env.owner_user_id` 裁剪、超时取消、结构化错误且不带请求头）与 `syncBaselineForBot`（按 `id` 后 `slug` 匹配蓝图摘要，仅返回标识与 digest 字段并仅更新 `lastSeenDigest` 与 `lastSeenAt`）。
- **Bot 工具（`server/bot-tools.ts`、`server/bot-memory.ts`）**：新增 `bot_hub_status`、`bot_hub_attach`、`bot_hub_detach`、`bot_sync_baseline`（均通过闭包绑定当前 Bot，无 `botId` 入参；`attach`/`detach` 受 `writePolicy: "confirm"` 门控，`bot_sync_baseline` 刻意无 `confirmed` 门禁且 `memberId` 缺省回落 `bot.ownerMemberId`）。

## 3. 不做清单

- 不做 UI。
- 不做蓝图正文拉取（H3a-detail）或三方合并。
- 不自动覆盖本地 `SOUL.md` / `AGENTS.md` / skills / knowledge / memory，不改 `lastSyncedDigest`。
- 不做 `promote_skill`、定时同步或凭据 rotate。
