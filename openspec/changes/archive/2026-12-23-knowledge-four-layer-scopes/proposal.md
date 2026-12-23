# 提案：知识库四层作用域（PR-1～PR-3）

> 在 `paseo-team-collab` 中建立四层只读 Markdown 知识库作用域（`host` / `team` / `member` / `bot`），先在 PR-1 完成 OpenSpec、契约、存储兼容层、路径与符号链接安全加固以及单测/安全测试。

## 1. 背景与目标

- 当前知识库仅支持 `shared` 和 `bot` 两层，缺少团队级（`team`）和成员级（`member`）隔离目录，也缺少 `hostAdminMemberIds`、`teamSlugs` 与 `shared ↔ host` 零迁移兼容机制。
- Phase 1 分 3 个 PR 交付：
  - **PR-1（本 PR 基础层）**：OpenSpec 文档、无循环依赖的 `shared/` 契约、Zod 4.6.7 JSON Schema 兼容的 `"shared" -> "host"` 预处理、4 层 `BotStore` 存储、`shared ↔ host` 零迁移读写兼容、`assertRealpathInside` 符号链接防护、最小编译/安全适配以及全量契约/兼容/安全测试。
  - **PR-2（运行时权限与工具）**：`hostAdminMemberIds` 与 `team`/`member` 写权限校验、4 层 `bot_knowledge_list` / `bot_knowledge_read` 与 `teamSlugs ∩ owner.teams` 动态交集、Personal Bot `member` 知识演进提案所有者审批及 `host`/`team` 禁止 Bot 提案、4 层 `[Knowledge Index]` 提示词分组。
  - **PR-3（UI、文档与归档）**：Workbench 与 Settings 界面、`client/locales/*`、`preview/showcase.ts` 与 `preview:verify`、`docs/guide*.md` 更新以及 `openspec archive knowledge-four-layer-scopes`。

## 2. 已确认的 7 项规则与 Hub Phase 2 最小边界

1. **Hub 独立优先（A）**：Phase 1 对 Hub 零改动、零调用；TC 团队元数据预留可选 `hubGroupId?: number`；Hub 联动另开 Phase 2。
2. **双轨职责分离（A）**：TC 管理轻量本地只读 Markdown（`host` / `team` / `member` / `bot`）；Hub 通过 H1 + MCP 管理 LLM-Wiki / CodeGraph。
3. **Hub 晋升边界（A）**：后续 Phase 2 仅允许脱敏后的 `host` / `team` 走 PR-only 晋升；禁止 `member` / `bot` 私有知识直接晋升 Hub；`bot_hub_promote_skill` 绝不向 Hub 的 `.strict()` 端点发送未知 `scope`/`scopeId` 或原始 `knowledge/*.md` 文件路径。
4. **宿主机写权限配置（`TeamCollabSettingsSchema`，`version: 1`）**：新增 `hostAdminMemberIds: string[]`（默认 `[]`；空数组表示所有启用花名册成员可写，非空表示仅列表内启用成员可写；在 PR-2 运行时强制执行），并新增 `teamMetadata`（含可选 `hubGroupId`）。
5. **Personal Bot `member` 知识保护**：Personal Bot 将 `member` 视为只读，仅允许通过 `bot_propose_evolution(target="knowledge", scope="member")` 提交所有者审批；禁止 Bot 对 `host`/`team` 提交提案（在 PR-2 运行时强制执行）。
6. **团队知识动态交集**：`BotKnowledgePolicy.teamSlugs` 默认 `[]`（最多 16 个有效 `TeamSlug`），运行时动态与 `owner.teams` 取交集（在 PR-2 运行时强制执行）。
7. **`shared ↔ host` 零迁移兼容**：`knowledge/host/**/*.md` 为主目录，`knowledge/shared/**/*.md` 为只读回退（启动不做 `mv`，也不主动创建 `shared/`）；列表先扫 `host/` 再合并无冲突的 `shared/`（统一标为 `scope: "host"`）；读取先查 `host/` 再回退 `shared/`；写入原子落盘 `host/`（`0o600`）并在成功后仅删除 `shared/` 下同名普通非符号链接文件（忽略 `ENOENT`，不碰符号链接或目录）；删除同时清理两边；API 永久将 `"shared"` 归一化为 `"host"`。

## 3. 不做清单

- 不修改任何 SQLite DDL（不触碰 `server/bot-memory.ts`、`server/usage-ledger.ts`）。
- 不修改宿主机实时 `~/.paseo/plugin-data/team-collab`、`secrets.json`、`bots-registry.json`（测试全部使用 `os.tmpdir()`）。
- 不在 Phase 1 修改 Hub 后端或向 Hub 发送新字段。
- 不在 PR-1 修改 `client/locales/*`、`docs/guide*`、`assets/*`、`package.json`、`package-lock.json`。
- 不在 PR-1 实现 PR-2 运行时权限/提案逻辑，也不执行 `openspec archive`。
