# 提案：Team Bots 2026 认知资产层升级与 Hub / Acktap 融合

总体架构全景见 [team-bots-2026-architecture.md](../../../docs/team-bots-2026-architecture.md)，本文档聚焦可落地范围、已确认决策与分期里程碑。

---

## 1. 背景与现状问题

核验现行 `Team Bots` 代码后，识别出以下结构性缺口：

1. **人设与操作规程耦合**：[bot-store.ts](../../../server/bot-store.ts) 仅维护 `SOUL.md` 与 `MEMORY.md`；[bot-memory.ts](../../../server/bot-memory.ts) 中的 `buildBotPromptInstructions` 把性格语气、业务流程与硬编码的 `[Bot Tooling Conventions]` 混在一起，难做差异化规则管理，也限制了精细化进化。
2. **缺少服务对象与团队画像**：[settings.ts](../../../shared/settings.ts) 的 `TeamMemberProfileSchema` 只有账号和团队归属，个人 Bot 缺乏所有者偏好记忆，团队 Bot 缺乏成员职责图谱与沟通习惯描述。
3. **只读知识库空缺与记忆无隔离**：缺少权威只读参考层（与 `codevai-hub` 的 `hub-knowledge` 无原生联动，本地也没有只读 `knowledge/`）；`memory/*.md` 没有按日日志与折叠生命周期，团队 Bot 共享记忆未隔离个人上下文，与 `hub-memory` 分工不清。
4. **私有 Skill 仍为单文件全量注入**：[bot-skills.ts](../../../server/bot-skills.ts) 对宿主机 Skill 采用路径按需加载，但对 Bot 私有 Skill 仅支持单文件 `SKILL.md` 并全量拼入提示词（超 16KB 截断），既无法附带 `references/` / `scripts/`，也与 `codevai-hub` GitOps 目录包不同构。
5. **跨仓凭据静态落盘风险**：共享开发机接入 `codevai-hub` 时缺乏短期 JIT Lease 消费与手机生物识别审批（`acktap`）联动，个人 Bot 难在不落盘长效 Key 的前提下安全访问 `private` 记忆。
6. **工作台 Tab 扩张压力**：[bot-inspector-panels.tsx](../../../client/bot-inspector-panels.tsx) 现行 `soul | memory | mcp | skills | triggers` 5 个平铺 Tab 已接近饱和，直接新增资产入口会挤压窄屏与移动端空间。

---

## 2. 已确认决策（Q1–Q9）

1. **Q1 定位**：优先补齐认知与资产层核心缺口（规则/人设拆分、成员与团队画像、只读知识库、分层与隔离记忆、渐进式 Skill 目录包）。
2. **Q2 指令双文件**：拆为 `SOUL.md`（性格/语气/价值观）+ `AGENTS.md`（作业规程/启动例程/协作红线/输出规范），旧 Bot 缺省自动回退模板；服务端凭据与托管工具安全底线保持代码强制注入。
3. **Q3 共享与局部画像**：宿主机维护 `profiles/members/<memberId>.md` 与 `profiles/teams/<teamSlug>.md`，Bot 内保留可选 `USER.md` 局部补充；个人 Bot 继承所有者画像，团队 Bot 继承团队画像与成员职责摘要。
4. **Q4–Q5 `codevai-hub` 深度联动 + 单机兜底**：
   - MCP 角色新增 `"knowledge"`，支持一键接入 `hub-knowledge` 与 `hub-memory`；
   - 下行支持从 Hub `AgentBlueprint` / `AgentStyle` / `knowledge_loadout` 初始化或同步基线；上行支持将审核通过的进化提案或成熟私有 Skill 包由人工一键推回 Hub 提团队 PR；
   - 无 Hub 时保留轻量本地只读 `knowledge/`（带 `when_to_use` 索引），绝不自建 AST 图谱、Wiki 编译或向量库。
5. **Q6 三项目独立 + 枢纽收口模式**：`paseo-team-collab`、`codevai-hub`、`acktap` 保持零强依赖独立可部署；融合时由 `paseo-team-collab` 仅向 `codevai-hub` 申领内存态短期 JIT Lease，共享开发机不落盘长效 `Agent Key`；高危提权或代领个人私有记忆由 Hub 经 `ApprovalProvider(acktap)` 唤醒手机 P-256 签字放行并支持 Grant TTL。
6. **Q7 本地三层记忆与团队隔离**：本地拆为 `MEMORY.md`（热守则）、`memory/daily/YYYY-MM-DD.md`（情景日志，定期折叠压缩）、`memory/topics/*.md`；团队 Bot 的个人上下文写 `memory/private/<memberId>/*.md`，**共享主会话严禁注入与检索**；Connected 模式与 `hub-memory` 分工协作。
7. **Q8 标准 Skill 目录包**：私有 `skills/<id>/` 升级为 `SKILL.md` + `references/` + `scripts/`，改索引渐进加载；严禁 Bot 自动写入或提案修改 `scripts/`；成熟包支持人工一键推回 Hub PR。
8. **Q9 5-Tab 重组与进化边界**：工作台右侧重整为 **`设定 | 知识 | 记忆 | 能力 | 运行`**，兼容旧路由参数；`BotEvolutionTarget` 扩展为 `soul | agents | private_skill | knowledge`（全部人工审批，禁改 `scripts/` 与共享画像）。

---

## 3. 分期里程碑

| 阶段                                                                            | 交付范围                                                                                                                                                                                                                                             | 验收标准                                                                                                                                                                 |
| :------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1：本地认知层与 5-Tab 重组**（`paseo-team-collab` 独立可交付）          | `SOUL.md` + `AGENTS.md`、宿主共享画像与 `USER.md`、本地只读 `knowledge/`（含 `when_to_use`）、三层本地记忆 + 团队 `private` 硬隔离 + 折叠、私有 Skill 目录包渐进加载（禁 Bot 写 `scripts/`）、5-Tab 重组与旧 Tab 路由兼容、`BotEvolutionTarget` 扩展 | 旧 Bot 零迁移成本自动生效；团队主会话单测验证绝不泄漏 `private` 记忆；Bot 写 `scripts/` 或 `knowledge/` 物理拦截；`npm run check:agent` 与 `npm run preview:verify` 全绿 |
| **Phase 2：`codevai-hub` 双向联动**                                             | 新增 `MCP role: "knowledge"`、Hub 连接检测与一键挂载预设、`Blueprint`/`Style`/`knowledge_loadout` 同步基线、成熟私有 Skill / 进化提案人工一键推回 Hub 创建候选并触发 PR                                                                              | Connected 模式可同时检索 `hub-knowledge` 与本地知识；Standalone 无 Hub 时自动降级零报错；双向联调与契约全测试通过                                                        |
| **Phase 3：零落盘 JIT Lease 消费**（3a 依赖 `codevai-hub`；3b 再依赖 `acktap`） | `agent.open.before` 按需向 Hub 申请短期最小权限 Lease 并仅注入进程内存（不写 `secrets.json`/settings）；展示 Lease TTL 与待审批状态（3a 为 Hub Web 审批，3b 起可走 `acktap`）；处理过期与断网优雅降级                                                | 共享机磁盘零长效 `Agent Key`；代领 `private` `hub-memory` 触发审批（3a Hub Web / 3b 手机）放行后自动续期；断连提示清晰不崩溃                                             |

---

## 4. 不做清单

- 不在 `paseo-team-collab` 内建设 AST 解析、LLM-Wiki 编译或向量检索管线（归 `codevai-hub`）。
- 不引入已淘汰的 `HEARTBEAT.md` 或 `TOOLS.md` 文本清单。
- 不允许 Bot 自动修改 `scripts/`、共享成员/团队画像或只读 `knowledge/`。
- 不要求 `paseo-team-collab`、`codevai-hub`、`acktap` 必须捆绑部署，任何一方独立运行不得因缺少另两方而降级失败。
