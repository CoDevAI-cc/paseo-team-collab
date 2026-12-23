# 技术设计：知识库四层作用域（PR-1～PR-3）

## 1. 目录结构

| 作用域             | 目录路径                                         | 初始化策略                    | `scopeId`                 |
| :----------------- | :----------------------------------------------- | :---------------------------- | :------------------------ |
| `host`（主）       | `<dataDir>/knowledge/host/**/*.md`               | 构造函数创建（`0o700`）       | 列表省略，读取返回 `null` |
| `host`（兼容回退） | `<dataDir>/knowledge/shared/**/*.md`             | 不主动创建、不做启动 `mv`     | 列表省略，读取返回 `null` |
| `team`             | `<dataDir>/knowledge/teams/<teamSlug>/**/*.md`   | 构造函数创建父目录（`0o700`） | 校验后的 `TeamSlug`       |
| `member`           | `<dataDir>/knowledge/members/<memberId>/**/*.md` | 构造函数创建父目录（`0o700`） | 校验后的 `TeamMemberId`   |
| `bot`              | `<dataDir>/bots/<botId>/knowledge/**/*.md`       | 按 Bot 目录创建（`0o700`）    | 校验后的 `BotId`          |

## 2. 契约与 Zod 4.6.7 兼容性

1. **避免循环依赖**：将 `MEMBER_ID_PATTERN`、`TEAM_SLUG_PATTERN`、`TeamMemberIdSchema`、`TeamSlugSchema`、`type TeamSlug` 从 `shared/settings.ts` 迁入 `shared/bots.ts`，再由 `shared/settings.ts` 和 `shared/contracts.ts` 转导出。
2. **禁止 `.transform()`**：在 Zod 4.6.7 中对带 `.transform()` 的持久化 Schema 调用 `z.toJSONSchema()` 会抛错；`BotKnowledgeScopeSchema` 使用 `z.preprocess((val) => (val === "shared" ? "host" : val), BotKnowledgeScopeEnumSchema)`。
3. **四层策略字段**：
   - `BotKnowledgePolicySchema` 保留 `mode`、`externalMcpIds`、`includeHostShared`，新增 `includeTeamKnowledge`（默认 `true`）、`includeMemberKnowledge`（默认 `true`）、`teamSlugs`（默认 `[]`，上限 `BOT_KNOWLEDGE_MAX_TEAM_SLUGS = 16`）。
   - 提供 `cloneDefaultBotKnowledgePolicy()` 避免共享可变数组引用，并提供 Hermes 安全的 `normalizeBotKnowledgeTeamSlugs()`（去空格、转小写、校验、保序去重、截断 16）。
   - `BotKnowledgeDocSummarySchema` 新增可选 `scopeId` 与 `canEdit`。
4. **宿主机设置（`shared/settings.ts`，保持 `version: 1`）**：
   - 新增 `HostAdminMemberIdsSchema = z.array(TeamMemberIdSchema).max(64)` 共享定义；`TeamCollabSettingsSchema.hostAdminMemberIds`（使用防御性 `.catch().default()`）与 `cachedSettings.hostAdminMemberIds` 为宿主机管理员配置的唯一事实源（Single Source of Truth），并通过 `getPolicies().hostAdminMemberIds`（`TeamCollabPoliciesSchema.hostAdminMemberIds`）向客户端与运行时透传。
   - 新增 `TeamMetadataEntrySchema`（`displayName?`、`description?`、`hubGroupId?` 正整数且 `.catch(undefined)`）。
   - `TeamCollabSettingsSchema` 新增 `teamMetadata`（`z.record(TeamSlugSchema, TeamMetadataEntrySchema)`），带防御性 `.catch().default()`。
5. **RPC 契约（`shared/bot-contracts.ts`）**：
   - `teamCollabBotsBrainReadRpc` 输出补充 `writableKnowledgeTargets`（`BotKnowledgeTargetSchema[]`），配合 `BotKnowledgeDocSummarySchema.canEdit` 下发文档级与目标级可写权限。
   - 新增 `teamCollabBotsKnowledgeListRpc`（`team_collab.bots.knowledge_list.request`）用于按 Bot 或单层作用域列出知识文档与可写目标。
   - `teamCollabBotsKnowledgeReadRpc`、`SaveRpc`、`DeleteRpc` 输入新增可选 `scopeId`。
   - `teamCollabBotsKnowledgeReadRpc` 输出新增 `scopeId: z.string().nullable().default(null)`。
6. **Hermes 与宿主约束**：`shared/` 不导入 `node:*`，且不在 `for` / `for..of` 循环体内创建延迟闭包。

## 3. 安全防护（`server/bot-store.ts` 与 `server/hub-skill-promoter.ts`）

- **`normalizeKnowledgeRelPath`**：拒绝非字符串、空白、`\0`；先将 `\` 转为 `/`；拒绝前导/尾随 `/`、`//`、`..`、空段、段 `.` / `..`、裸 `knowledge` / `.md` / `knowledge/.md`；补齐 `knowledge/` 前缀与 `.md` 后缀；正则校验并通过 `path.posix.normalize(withExt) === withExt` 往返校验。
- **`assertRealpathInside(rootDir, candidatePath)`**：
  - 先做词法边界检查（`assertSubpathInside`）。
  - 兼容 macOS `/var` -> `/private/var`：根目录存在时要求 `lstatSync` 非符号链接目录并取 `realpathSync`；不存在时向上查找最近存在祖先再拼接相对路径。
  - 逐段执行 `lstatSync`，遇到符号链接立即抛错，遇到 `ENOENT` 停止。
  - 校验最后存在节点的 `realpathSync` 位于 `realRoot` 内。
- **双层校验与原子写**：所有读写删列表操作均同时校验 `assertRealpathInside(dataDir, scopeRootDir)` 和 `assertRealpathInside(scopeRootDir, targetPath)`；写入逐段以 `0o700` 创建目录（拒绝任何符号链接），拒绝已有符号链接或目录目标，通过 `writeFileAtomicSecure(targetPath, markdown, 0o600)` 原子写入。
- **`shared ↔ host` 兼容语义**：
  - `listHostKnowledge()`（`listSharedKnowledge()` 委托它）先扫 `host/`，再合并无路径冲突的 `shared/` 文档，全部输出 `scope: "host"` 且省略 `scopeId`。
  - `readKnowledgeDoc("host" | "shared", ...)` 拒绝非空 `scopeId`，先读 `host/` 再回退 `shared/`，两边都执行符号链接检查。
  - `writeKnowledgeDoc("host" | "shared", ...)` 先原子写入 `host/`，成功后仅当 `shared/` 通过 `assertRealpathInside` 且目标为普通非符号链接文件时执行 `unlinkSync`（忽略 `ENOENT`、符号链接和目录，不让旧目录清理失败影响主写入）。
  - `deleteKnowledgeDoc("host" | "shared", ...)` 先预校验两边路径边界，再分别删除普通非符号链接文件，任一删除即返回 `true`。
- **Hub 晋升安全边界（`server/hub-skill-promoter.ts`）**：
  - `buildKnowledgeSkillBundle` 拒绝非 `bot` 提案作用域以及 `knowledge/members/`、`knowledge/teams/`、`knowledge/host/`、`knowledge/shared/` 路径（返回 `blocked_local`、`FORBIDDEN_TARGET`）。
  - 在发往 Hub `.strict()` 端点的请求体构造完成后断言不含 `scope`、`scopeId`，且 `files` 中不存在 `knowledge/` 路径。

## 4. PR-1 最小编译/安全适配与 PR-2/PR-3 边界

- PR-1 中 `BotRuntime` 仅规范化 `"shared" -> "host"`、对 `team` / `member` 显式 fail-closed（报错说明延后至 PR-2），并保留 `host` / `shared` / `bot` 现有行为。
- `bot_knowledge_read` 对输入 `scope` 做 `"shared" -> "host"` 预处理并保持 `includeHostShared === false` 拦截。
- `client/bot-knowledge-panel.tsx` 仅做最小兼容改动（展开现有 `knowledgePolicy` 字段及 `"shared" -> "host"` 字面量），零 UI 功能/文案/样式改动。
- **PR-2 已落地**：统一权限/列表/索引 helper（`server/bot-knowledge-access.ts`），串联 `BotRuntime` / `bot-tools` / `bot-text-optimizer` / `buildBotPromptInstructions`；`BotStore` 构造函数对已存在 `dataDir` 先做 `realpathSync` 目录归一化同时保留内部逐段 `lstatSync` symlink 拦截；落地 5 处硬隔离校验、`hostAdminMemberIds` 写删控制、`teamSlugs ∩ owner.teams` 运行时交集、Personal Bot `scope="member"` 演进提案所有者审批（通过 `knowledge/members/<ownerId>/...` 路径编码免改 SQLite DDL）、`bot_knowledge_list`/`bot_knowledge_read` 四层优先级与多组候选提示、`6144B` 自底向上保底与顺延 `[Knowledge Index]`。
- **Hub Phase 2 最小边界**：仅预留 `teamMetadata[slug].hubGroupId?: number`；未来晋升仅允许脱敏后的 `host`/`team` 走 PR-only 流程，`member`/`bot` 私有知识禁止直接晋升至 Hub。
