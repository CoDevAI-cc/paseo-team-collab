# 提案：Hub H3a-detail 蓝图三方合并与 H3b 技能 PR 回流（Phase 1.5）

> 在 `paseo-team-collab` 补齐 Team Collab 与 `codevai-hub` 之间的双向服务端闭环：下行接通 H3a-detail 蓝图详情、本地快照与 Markdown 三方合并预览/应用；上行接通本地脱敏预检与人工确认驱动的 H3b PR-only 技能回流。前端 UI 入口明确拆单至 Phase 1.5b。

## 1. 背景与目标

- Phase 1 已落地 `cdah_env_*` 凭据惰性读取、`BotHubBindingSchema`、`baseline` 摘要客户端与 4 个元数据工具。
- Hub `main` 分支现已提供 H3a-detail（`GET /api/agent-hub/env-daemon/team-bots/blueprints/:blueprintId?memberId=...`）与 H3b（`POST /api/agent-hub/env-daemon/team-bots/skills/promote`）。
- 本变更在保持 Standalone 兼容、凭据零落盘、隐私隔离和人工确认门禁前提下，完成 `shared/`、`server/`、3 个 RPC、3 个 Bot 工具与文档更新。

## 2. 变更范围

- **Schema 与本地快照**：`BotHubBindingSchema` 增补可选 `lastSyncedDetailDigest`、`lastSyncedAt`；`BotStore` 新增 `<botDir>/hub-baseline-snapshot.json` 读写（`0o600` 原子写、防 symlink、Zod 校验）。
- **纯函数三方合并器**：新增 `shared/hub-three-way-merge.ts`（行级 LCS diff3、首次同步非空冲突保护、复杂度预算兜底、未解决冲突标记检测）。
- **下行预览与受控应用**：在 `server/hub-baseline-client.ts` 新增 `fetchTeamBotBlueprintDetail`，在 `server/hub-blueprint-sync.ts` 实现只读 `previewBlueprintForBot` 与带 `expectedDetailDigest`/并发重检的 `applyBlueprintForBot`。
- **上行脱敏预检与 PR 回流**：新增 `shared/hub-skill-preflight.ts`（与 Hub 规则对齐、零原文泄露）与 `server/hub-skill-promoter.ts`（仅限已采纳的 `private_skill`/`knowledge` 提案或本地 `skillId`，先预检再读凭据/发 HTTP，仅允许 `pull_request`）。
- **RPC、Bot 工具与文档**：新增 `hub_blueprint_preview`、`hub_blueprint_apply`、`hub_promote_skill` 3 个 RPC 与 `bot_hub_diff_blueprint`、`bot_hub_apply_blueprint`、`bot_hub_promote_skill` 3 个工具，更新提示词约定与 `docs/team-bots-2026-architecture.md`。

## 3. 不做清单

- 不改动 `client/` 前端 UI（拆单至后续 Phase 1.5b）。
- 不挂载到定时学习、自动调度或自动采纳路径。
- 不传或暴露 `publish_mode: "direct_push"`。
- 不修改 `USER.md`、`MEMORY.md`、`memory/`、`profiles/`、`writePolicy`、`allowedProjectKeys` 或 `guardrails`。
- 不修改 Hub 仓库代码，不升级 `package.json` 版本号，暂不归档本 OpenSpec 变更。
