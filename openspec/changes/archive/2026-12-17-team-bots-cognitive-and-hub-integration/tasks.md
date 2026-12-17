# 任务清单：Team Bots 2026 认知资产层升级与 Hub / Acktap 融合

按三阶段渐进实施。**阶段一完全独立于外部仓库**，可在本仓直接开发与验证；阶段二、三依赖 [cross-repo-requests.md](cross-repo-requests.md) 在 `codevai-hub` 与 `acktap` 侧接口就绪后联调落地。

---

## Phase 1：`paseo-team-collab` 本地认知层与 5-Tab 重组（零外部阻塞）

- [x] **P1.1 共享契约与 Schema 增量（`shared/bots.ts`、`shared/bot-contracts.ts`）**
  - 扩展 `BotMcpRoleSchema`（增加 `"knowledge"`）、`BotEvolutionTargetSchema`（增加 `"agents" | "knowledge"`）、`TextOptimizeFieldKindSchema`（增加 `"bot_agents" | "bot_profile" | "bot_knowledge"`）
  - 新增 `BotKnowledgePolicySchema`、扩展 `BotMemoryPolicySchema`（`dailyAutoFold`、`recentDailyDays`），所有新增持久化字段附带 `.catch().default()`，保持 `version: 1`
  - 新增 `BotInspectorTab` 新 5-Tab 类型及兼容旧参数（`soul`/`mcp`/`skills`/`triggers`）的归一化映射函数
  - 声明画像、本地知识、Skill 目录包文件管理、记忆折叠等 RPC 契约
- [x] **P1.2 存储与记忆隔离（`server/bot-store.ts`、`server/bot-memory.ts`、`server/bot-skills.ts`、`server/bot-tools.ts`）**
  - `BotStore` 新增 `AGENTS.md` / `USER.md`、共享 `profiles/members|teams`、共享与私有 `knowledge/`、分层 `memory/{daily,topics,private}`、标准 Skill 包（`SKILL.md` + `references/` + `scripts/`）读写方法与路径/symlink 防护
  - `BotMemoryStore` 迁移至 Schema v3，增加 `scope` 与 `owner_member_id` 列；在 `bot_memory_read` / `bot_memory_search` 强制拦截团队主会话读取任何 `private` 记忆
  - `resolveBotSkills` 改为索引渐进加载，新增 `bot_skill_read`、`bot_knowledge_list`、`bot_knowledge_read`；`bot_propose_evolution` 扩展目标并物理禁止修改 `scripts/` 与共享画像
  - `buildBotPromptInstructions` 按设计次序装配 9 段系统上下文并控制字节预算
- [x] **P1.3 客户端 5-Tab 重组与多语言（`client/`、`preview/`）**
  - `bot-inspector-panels.tsx` 与 `bot-workbench-screen.tsx` 拆分为 `设定 | 知识 | 记忆 | 能力 | 运行` 5 大 Tab，保持旧 URL/Inbox 参数跳转兼容
  - 补充 `AGENTS.md`、共享/局部画像编辑、只读 `knowledge/`、私有 Skill 包 `references/` 管理（`scripts/` 仅做只读展示）与记忆折叠操作入口
  - 补全 `client/locales/en.json`、`client/locales/zh-CN.json`、`client/messages.ts` 及 `preview/showcase.ts` 虚构演示数据
- [x] **P1.4 Phase 1 测试与全量验收**
  - 补齐单元测试：旧 Bot 回退默认 `AGENTS.md`、团队 Bot 主会话隐私硬隔离、Bot 禁写 `scripts/` 与共享画像、渐进式 Skill 索引不截断、路由 Tab 兼容映射
  - 运行 `npm run check:agent` 与 `npm run preview:verify` 全绿无报错

---

## Phase 2：`paseo-team-collab` ↔ `codevai-hub` 双向联动

- [ ] **P2.1 Hub 连接预设与协议扩展**
  - `shared/bots.ts` 增加 `BotHubBindingSchema`（仅存无密钥元数据）；`server/bot-text-optimizer.ts` / `server/bot-runtime.ts` 支持 `hub-knowledge`（`role: "knowledge"`）与 `hub-memory`（`role: "memory"`）快捷模板识别与健康探测
- [ ] **P2.2 下行同步基线与上行 Skill 回推 PR**
  - 实现 `team_collab.bots.hub.status.request`、`sync_baseline`（拉取 `AgentBlueprint`/`Style`/`knowledge_loadout` 生成 diff 预览后按确认应用）与 `promote_skill`（打包私有 Skill 目录并调 Hub 接口创建候选与团队 PR）
  - 在 `设定`、`知识`、`能力` Tab 接入 Hub 基线状态、`hub-knowledge` 加载概览及「推送到 Hub 提 PR」按钮（无 Hub 时隐藏或温和降级）
- [ ] **P2.3 Phase 2 测试与联调验收**
  - 覆盖 Hub 连接/断连降级、基线 diff 合并、私有 Skill 打包回推契约测试（Mock + 集成）
  - 运行 `npm run check:agent` 与 `npm run preview:verify` 全绿

---

## Phase 3a：零落盘内存态 JIT Lease 消费（依赖 `codevai-hub` H1/H2 就绪，Hub Web 审批，不依赖 `acktap`）

- [ ] **P3.1 内存态 `HubLeaseBroker` 与 `agent.open.before` 注入**
  - 新增纯内存 Lease 管理器（支持按 `(memberId, botId, scopes)` 缓存与 TTL 续期，**严禁落盘至 `secrets.json`、SQLite 或配置文件**）
  - `handleAgentOpenBefore` 动态申请短期 `ephemeral_token` 注入当前线程进程内存；处理 `approval_pending`（按 `provider` 展示渠道）与失效重签；调用 `POST /api/agent-keys/ephemeral`，轮询 `GET /api/agent-keys/ephemeral/{approval_id}?wait=25`
- [ ] **P3.2 运行态监控展示与安全审计**
  - 在 `运行` Tab 新增 Hub JIT Lease 状态面板（展示当前生效 Scope、TTL 倒计时与待审批提醒，严禁回传 Token）
  - 补齐安全测试：验证磁盘无任何长效 `Agent Key` 残留、`secrets.json` 与 `bots-registry.json` 零敏感字段泄漏
  - 运行 `npm run check:agent` 全绿并通过跨仓端到端演练

---

## Phase 3b：接入 `acktap` 手机审批（依赖 `acktap` 外部审批契约冻结 + `codevai-hub` acktap 适配器）

- [ ] **P3b.1 审批渠道展示**：`运行` Tab 与工作台提示中区分 `web` / `acktap` 渠道，文案提示在手机确认；本仓不直连 `acktap`，只消费 Hub 返回的 `provider` 与状态
- [ ] **P3b.2 联调验收**：Hub 开启 `acktap` 适配器后，`approval_pending` 状态流转、Grant 窗口内免重复审批、`acktap` 不可用时 Hub 退回 Web 审批的端到端演练
