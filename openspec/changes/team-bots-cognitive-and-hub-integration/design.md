# 技术设计：Team Bots 2026 认知资产层与 Hub / Acktap 融合

本文档定义 `paseo-team-collab` 内部代码级实现契约（存储、Schema、SQLite、提示词组装、内存态 Lease 与跨端 UI），跨仓库需要 `codevai-hub` 与 `acktap` 配合的接口另见 [cross-repo-requests.md](cross-repo-requests.md)。所有设计严格遵守仓库约束：运行包仅含 `client/`、`server/`、`shared/`、`index.client.tsx`、`index.server.ts`；持久化 Settings 保持 `version: 1`；原生端零 Web-only 样式与零嵌套 `<Pressable>`。

---

## 一、文件系统与 `BotStore` 扩展（`server/bot-store.ts`）

### 1.1 目录结构与路径安全

所有读写路径必须继续通过 `assertSubpathInside(...)` + `lstatSync` 拒绝符号链接与 `..` 越界：

- **宿主共享画像**：
  - `dataDir/profiles/members/<memberId>.md`
  - `dataDir/profiles/teams/<teamSlug>.md`
  - 新增 `readMemberProfile(memberId)` / `writeMemberProfile(memberId, md)`、`readTeamProfile(teamSlug)` / `writeTeamProfile(teamSlug, md)`。
- **宿主共享与 Bot 私有只读知识**：
  - `dataDir/knowledge/shared/<relPath>.md`（`relPath` 白名单 `/^[a-zA-Z0-9._/-]+\.md$/`）
  - `dataDir/bots/<botId>/knowledge/<relPath>.md`
  - 可选 YAML frontmatter 解析 `title` 与 `when_to_use`（触发适用条件摘要，供提示词轻量索引使用）。
- **指令与局部画像**：
  - `dataDir/bots/<botId>/AGENTS.md`（新增 `readAgents(botId)` / `writeAgents(botId, md)`；若文件不存在，返回基于 `bot.templateId` 的默认规程模板，保证旧 Bot 无感迁移）。
  - `dataDir/bots/<botId>/USER.md`（可选局部补充）。
- **分层记忆子目录**：
  - 保留 `MEMORY.md`（热守则，上限沿用 `memoryPolicy.coreMemoryMaxBytes`）；
  - 规范化 `normalizeArchiveMemoryRelPath` 支持 `daily/YYYY-MM-DD.md`、`topics/<name>.md`、`private/<memberId>/<name>.md` 以及历史直接挂在 `memory/<name>.md` 的文件（向后兼容）。
- **标准 Skill 目录包**：
  - `dataDir/bots/<botId>/skills/<skillId>/SKILL.md`
  - `dataDir/bots/<botId>/skills/<skillId>/references/*.md`（最多 2 级相对路径，仅文本/Markdown）
  - `dataDir/bots/<botId>/skills/<skillId>/scripts/*`（**物理只读保护**：仅允许人类通过本地文件或专门的人工编辑 RPC 管理；`bot_propose_evolution` 与内置工具硬编码拒绝任何触及 `scripts/` 的写或提案请求）。

---

## 二、Schema 兼容增量与 RPC 契约（`shared/bots.ts`、`shared/bot-contracts.ts`）

### 2.1 `shared/bots.ts`（保持 `version: 1`，严禁 `.strict()`）

1. **`BotMcpRoleSchema`**：由 `z.enum(["general", "memory"])` 扩展为 `z.enum(["general", "memory", "knowledge"]).catch("general")`（`externalKnowledgeMcpIds` 同步纳入 `BotKnowledgePolicySchema`）。
2. **`BotEvolutionTargetSchema`**：扩展为 `z.enum(["soul", "agents", "private_skill", "knowledge"])`，`knowledge` 提案允许指定目标相对路径并默认写入 `knowledge/proposed-*.md`（仅人工批准后落盘）。
3. **`TextOptimizeFieldKindSchema`**：补齐 `"bot_agents"`、`"bot_profile"`、`"bot_knowledge"`，复用现有 `AgentTextAssist`。
4. **`BotDefinitionSchema` 增量可选字段**（全部附带 `.catch(<default>).default(<default>)`）：
   - `knowledgePolicy`: `{ mode: "local" | "hub" | "hybrid", externalMcpIds: string[], includeHostShared: boolean }`
   - `hubBinding`: `{ enabled: boolean, endpointUrl?: string, blueprintId?: string, styleId?: string, autoSyncBaseline: boolean, lastSyncedDigest?: string, lastSyncedAt?: string }`（仅存无密钥元数据；设备身份与 Lease 凭据严禁进入 `bots-registry.json`）。
   - `memoryPolicy` 增量扩展：`dailyAutoFold: boolean`（默认 `false`）、`recentDailyDays: number`（默认 `1`，上限 `3`）。
5. **路由 Tab 映射辅助函数**：`normalizeBotInspectorTab(raw)` 将历史 `"soul" -> "setup"`、`"mcp" | "skills" -> "capabilities"`、`"triggers" -> "runtime"` 无缝映射至新 5-Tab（`"setup" | "knowledge" | "memory" | "capabilities" | "runtime"`）。

### 2.2 `shared/bot-contracts.ts` 规划 RPC 清单

所有 RPC 名符合 `/^[a-z][a-z0-9._-]*$/` 并在 `index.server.ts` 注册 handler：

- **Phase 1**：
  - `team_collab.bots.profiles.get.request` / `team_collab.bots.profiles.save.request`：读写成员与团队共享画像（团队画像仅成员可见、仅 maintainer 或管理员可改；个人画像仅本人可读写）。
  - `team_collab.bots.knowledge.list.request` / `read` / `save` / `delete`：管理宿主共享与 Bot 私有只读 `knowledge/`。
  - `team_collab.bots.brain.read.request` / `save`: 扩展返回与保存 `agentsMarkdown`、`userMarkdown`、继承的画像摘要、`knowledgeDocs` 及私有 Skill 包内 `references/` 文件清单。
  - `team_collab.bots.skill.file_save.request` / `file_delete`: 管理私有 Skill 包内 `references/*.md`（拒绝 `scripts/` 自动写入与路径穿越）。
  - `team_collab.bots.memory.fold.request`: 将指定日期范围 `daily/` 日志由模型提炼合并提案或直接折叠进 `MEMORY.md`（超限前检查 `coreMemoryMaxBytes`）。
- **Phase 2（`codevai-hub` 联动）**：
  - `team_collab.bots.hub.status.request`：探测 Hub 健康、版本（Cluster 模式能力）、可用 `Blueprint`/`Style` 列表。
  - `team_collab.bots.hub.sync_baseline.request`：从选定 Hub `Blueprint` / `Style` 拉取基线，生成与本地 `SOUL.md` / `AGENTS.md` / `MCP` / `knowledge_loadout` 的差异预览后按确认应用（不静默覆盖手工定制）。
  - `team_collab.bots.hub.promote_skill.request`：将 Bot 成熟私有 Skill 目录包（`SKILL.md` + `references/` + 人类维护的 `scripts/`）打包推送到 Hub 候选并触发 `promote` 流程，返回 Hub PR 链接。
- **Phase 3（JIT Lease 状态）**：
  - `team_collab.bots.hub.lease_status.request`：查询当前宿主机各 Bot 的内存态 Lease 摘要（有效 Scope、剩余 TTL、是否挂起等待审批及审批渠道，**绝不返回 Token 明文**）。

---

## 三、SQLite 与记忆隔离设计（`server/bot-memory.ts`）

### 3.1 `bot_memory_docs` 与 `bot_memory_fts` 作用域隔离

沿用 `PRAGMA table_info` + `ALTER TABLE` 幂等迁移模式，将 `BOT_MEMORY_SCHEMA_VERSION` 递增至 `3`：

- `bot_memory_docs` 新增：
  - `scope TEXT NOT NULL DEFAULT 'shared'`（取值：`'core' | 'daily' | 'topic' | 'private' | 'shared'`）
  - `owner_member_id TEXT`（仅 `scope = 'private'` 时有值，规范化为小写）
- `bot_memory_fts` 重建或补建索引列以配合 `JOIN bot_memory_docs` 按 `(scope, owner_member_id)` 过滤。
- **强隔离不变量**：
  - 当 Bot `scope === "team"` 且当前会话为共享团队主会话或多人可见话题时，`bot_memory_read` / `bot_memory_search` **强制过滤 `scope != 'private'`**；尝试按路径直接读取 `memory/private/*` 返回权限拒绝；
  - 仅当当前话题标记为单成员私有上下文（`createdByMemberId === actorMemberId` 且显式为私人对话上下文）时，才允许读写该 `memberId` 自己的 `memory/private/<memberId>/*`；
  - 任何成员永远不可读其他成员的 `private/` 目录。

### 3.2 内置工具集扩展（`server/bot-tools.ts`）

- 新增只读工具 `bot_knowledge_list` / `bot_knowledge_read`（仅读取当前 Bot 允许访问的本地共享/私有 `knowledge/`，无写入工具）。
- 新增渐进技能读取工具 `bot_skill_read`（读取已启用私有 Skill 的 `SKILL.md` 正文及 `references/*.md` 清单与内容，彻底替换全量系统提示词注入）。
- 扩展 `bot_propose_evolution`：`target` 支持 `"soul" | "agents" | "private_skill" | "knowledge"`；硬拒绝 `scripts/` 路径与共享画像路径；对 `bot_memory_write` 强制拦截写 `private/` 的跨成员越权请求。

---

## 四、提示词装配顺序与零落盘 JIT Lease 流程（`server/bot-runtime.ts`）

### 4.1 `buildBotPromptInstructions` 装配次序

按稳定高频命中 Prompt Cache 的顺序拼接（低频稳定静态层在前，动态记忆摘要在后）：

1. `[Team Collab Bot Identity]`（`botId`、名称、个人/团队归属、团队 `@member` 礼仪）
2. `[Bot Soul]`（`SOUL.md`）
3. `[Bot Operating Manual]`（`AGENTS.md`）
4. `[User / Team Profile]`（个人 Bot 注入 `profiles/members/<owner>.md`；团队 Bot 注入 `profiles/teams/<slug>.md`；叠加 `USER.md` 局部补充，总字节设软上限如 4KB）
5. `[Bot Guardrails]` + `[Bot Tooling Conventions]`（代码硬注入的安全底线、凭据脱敏、写策略、作用域白名单）
6. `[Knowledge Index]`（已接入 `hub-knowledge` 工具说明 + 本地只读 `knowledge/` 的 `relPath + when_to_use` 轻索引，限 4KB）
7. `[Bot Skills Index]`（宿主机 Skill 索引 + 私有 Skill 目录包轻索引；仅显式标记 `always_load: true` 且小体积的私有 Skill 才内联核心段，其余均通过 `bot_skill_read` 按需读取，彻底消除 16KB 截断丢失）
8. `[Attached MCP Servers]`（按角色分组标注 `knowledge` / `memory` / `general`）
9. `[Memory Policy & Core Memory]`（`MEMORY.md` 热守则 + 可选最近 `recentDailyDays` 天 `daily/` 简短摘要 + `hub-memory` 边界提示）

### 4.2 Phase 3：内存态 JIT Lease 注入与降级（`handleAgentOpenBefore`）

- 引入 `HubLeaseBroker`（纯内存 `Map<cacheKey, { token, expiresAt, scopes }>`，**严禁持久化到 `secrets.json`、SQLite 或磁盘**）：
  1. 若 Bot 启用了 Hub 托管（`hubBinding.enabled`）且存在需要 Hub 凭据的 `hub-knowledge` / `hub-memory` / LLM 网关配置，在 `agent.open.before` 读取宿主机弱设备凭据，携带 `actorMemberId`、`botId`、`requestedScopes`、`blueprintId` 向 `codevai-hub` 发起 `POST /api/agent-keys/ephemeral`（Hub 侧路径名；本仓内部仍称 Lease）。
  2. 若命中 Hub 策略直发（或仍在 `acktap` Grant 有效期内），拿到短期 `ephemeral_token` 后仅写入本次返回的 `mcpServers[id].headers` 与受控进程 `env` 内存对象。
  3. 若返回 `approval_pending`（`provider` 为 `web`：成员在 Hub 控制台确认；Phase 3b 起可为 `acktap`：手机生物识别）；用 `GET /api/agent-keys/ephemeral/{approval_id}?wait=25` 轮询，在工作台顶部与运行 Tab 展示待审批提示（并向当前会话发出清晰提示要求用户在手机确认后继续），不阻塞宿主机其他非 Hub Bot 运行。
  4. 若无 Hub 配置或 Hub 不可达：Standalone 能力（本地记忆、`knowledge/`、Skills、非 Hub MCP）继续正常工作，绝不连带崩溃。

---

## 五、客户端 5-Tab 信息架构与样式合规（`client/`）

- [client/bot-inspector-panels.tsx](../../../client/bot-inspector-panels.tsx) 与 [client/bot-workbench-screen.tsx](../../../client/bot-workbench-screen.tsx) 将 Tab 重组为：
  - `setup`（设定）：子分段切换 `SOUL.md` | `AGENTS.md` | `画像(成员/团队 + 局部补充)` | `Hub 基线`（如有）；接入 `AgentTextAssist`。
  - `knowledge`（知识）：上半区显示 `hub-knowledge`（CodeGraph / Wiki）连接与加载摘要；下半区显示本地共享/私有 `knowledge/` 只读目录与预览编辑器，以及 `knowledge` 类进化提案审核卡。
  - `memory`（记忆）：记忆模式（本地 / MCP / 混合）、`MEMORY.md`、每日日志折叠操作、专题与个人隔离目录预览（仅限本人可见个人目录）、FTS 搜索。
  - `capabilities`（能力）：宿主机 Skills + 私有 Skill 目录包（含 `references/` 编辑器与只读 `scripts/` 列表 + 一键推回 Hub PR 按钮）+ MCP 服务器 + 内置工具组。
  - `runtime`（运行）：定时与事件触发、Webhook、预算与写策略护栏、Hub JIT Lease 实时状态条。
- 严格遵循 `tests/native-styles.test.tsx`、`tests/sidebar-ui-i18n.test.ts` 与 `tests/paseo-runtime-invariants.test.ts`：
  - 新增文本全部落入 `client/locales/en.json` 与 `client/locales/zh-CN.json` 并通过 `client/messages.ts` 声明；
  - 不使用嵌套 `<Pressable>`、不使用 `< 10` 的 `fontSize`、新增 `<Icon>` 纳入 `preview/` 白名单校验；
  - 同步更新 `preview/showcase.ts` 虚构 Acme Corp 演示数据，不出现任何真实路径或密钥。
