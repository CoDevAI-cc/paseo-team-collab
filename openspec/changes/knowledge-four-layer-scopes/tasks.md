# 任务清单

## PR-1：OpenSpec、契约、4 层存储与安全加固

- [x] 新增 `openspec/changes/knowledge-four-layer-scopes/`（`proposal.md`、`design.md`、`tasks.md`、`specs/knowledge-four-layer-scopes/spec.md`）并通过 `openspec validate knowledge-four-layer-scopes --strict`。
- [x] 将 `MEMBER_ID_PATTERN`、`TEAM_SLUG_PATTERN`、`TeamMemberIdSchema`、`TeamSlugSchema`、`TeamSlug` 迁入 `shared/bots.ts` 消除循环依赖，并在 `shared/settings.ts` 与 `shared/contracts.ts` 转导出。
- [x] 在 `shared/bots.ts`、`shared/settings.ts`（`version: 1`）、`shared/bot-contracts.ts` 与 `shared/contracts.ts` 扩展 4 层知识作用域、`BotKnowledgePolicy`、`hostAdminMemberIds`、`teamMetadata`（含 `hubGroupId`）及 RPC `scopeId` 字段，确保 `z.toJSONSchema()` 可用。
- [x] 在 `server/bot-store.ts` 实现 `assertRealpathInside`、严格 `normalizeKnowledgeRelPath`、4 层目录/解析器/CRUD、`0o700`/`0o600` 原子写入与 `shared ↔ host` 零迁移兼容。
- [x] 在 `server/bot-runtime.ts`、`server/bot-tools.ts`、`server/hub-skill-promoter.ts` 与 `client/bot-knowledge-panel.tsx` 完成最小编译/安全适配（含 `team`/`member` fail-closed 与 Hub `.strict()` 边界检查）。
- [x] 新增 `tests/knowledge-four-layer-scopes.test.ts` 覆盖契约、JSON Schema、4 层 CRUD、POSIX 权限、`shared ↔ host` 兼容与安全用例，并通过 `npm run format:changed` 与 `npm run check:agent`。

## PR-2：运行时权限、工具与提示词索引

- [x] 实现 `hostAdminMemberIds`、`team`、`member` 完整写权限校验与 `canEdit` / `writableKnowledgeTargets` 返回值（含统一 helper `server/bot-knowledge-access.ts` 与 `dataDir` symlink 归一化）。
- [x] 在 `bot_knowledge_list` / `bot_knowledge_read`、`BotTextOptimizer` 与 `[Knowledge Index]`（6144B 自底向上保底 + 余额顺延）中接入 4 层知识与 `teamSlugs ∩ owner.teams` 动态交集。
- [x] 支持 Personal Bot `bot_propose_evolution(target="knowledge", scope="member")` 所有者审批，并禁止 Bot 对 `host`/`team` 发起知识提案及团队 Bot 发起 `member` 提案。
- [x] 补充 PR-2 权限、交集、演进提案与提示词分组测试。

## PR-3：UI、本地化、文档与归档

- [ ] 在 Workbench 与 Settings 中新增 4 层知识库、`hostAdminMemberIds` 与 `teamMetadata` 管理界面。
- [ ] 更新 `client/locales/*`、`preview/showcase.ts`（运行 `npm run preview:verify`）、`docs/guide.md` 与 `docs/guide.zh-CN.md`。
- [ ] 执行 `openspec archive knowledge-four-layer-scopes`。
