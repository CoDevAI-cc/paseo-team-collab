# 跨仓协作需求单：`codevai-hub` 与 `acktap`

三项目必须各自独立部署。任意一方未启用另外两方时，原有核心功能完整可用。

> 修订记录（2026-12-17 评审）：H1 路径改为 `ephemeral`，避开 Hub 已有的 `/api/edge/v1/credit/lease`；acktap 接入延后到 Phase 3b；H3 拆分；A1 v1 去掉 Webhook。
> 修订记录（2026-12-21 jerry 拍板）：H1 迁至 env-daemon/team-bots/ephemeral-keys；H3b 落 env-daemon/team-bots/skills/promote；机器身份与成员身份拆分；profiles/members/<id>.md 归属本地。
> 两仓的详细规格：Hub `openspec/changes/team-bots-ephemeral-lease/`；acktap `openspec/changes/external-approval-contract/` 与 `docs/V1_2_EXTERNAL_CONTRACT.md`。

## 一、`codevai-hub`

| 需求       | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 阶段                                                                                      |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| H3a        | 只读基线摘要：`GET /api/agent-hub/env-daemon/team-bots/baseline`（`Env Credential` 鉴权）；返回 `AgentBlueprint`、`AgentStyle`、`knowledge_loadout`，含 `content_sha256`，无 prompt 全文                                                                                                                                                                                                                                                                                                                                            | Phase 2，**Hub 侧已实现（codex/opsx-team-bots-baseline，已 rebase origin/main，未合入）** |
| H3a-detail | 蓝图详情按需拉取：`GET /api/agent-hub/env-daemon/team-bots/blueprints/:blueprintId`（同鉴权，支持 `If-None-Match` / `content_sha256` 条件 GET）；单向返回渲染后的 `soul`/`agents`/`style` 正文、`skills`、`knowledge_loadout` 与受治理 `capabilityIntent` 词表（`readOnly` / `canDispatch` / `canMutateWorkspace` / `needsNotify` / `approvalGated`，禁止 `paseoHints`）；**严禁向 Hub 上传本地自定义 Prompt**，diff 与三方合并完全在 Paseo 本地完成（`hubBinding` 必须保留最近一次已应用基线的 `digest` 与内容快照以支持三方合并） | Hub 蓝图联动前提                                                                          |
| H1         | `POST /api/agent-hub/env-daemon/team-bots/ephemeral-keys`、`GET /api/agent-hub/env-daemon/team-bots/ephemeral-keys/{approval_id}?wait=25`、`DELETE /api/agent-hub/env-daemon/team-bots/ephemeral-keys/{lease_id}`（`Env Credential` + 显式 `memberId` 绑定校验）；成员审批 `POST /api/agent-hub/team-bots/ephemeral-keys/{approval_id}/decide`（JWT）；`member_id`、`bot_id`、`scopes`、`ttl_sec`≤3600、`max_cost_usd`；低危 `200 issued`，需确认 `202 approval_pending`                                                            | Phase 3a                                                                                  |
| H2         | `ApprovalProvider` 接口，默认 `builtin_web`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Phase 3a                                                                                  |
| H2'        | `acktap` 适配器与 Grant TTL 缓存                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Phase 3b                                                                                  |
| H3b        | `POST /api/agent-hub/env-daemon/team-bots/skills/promote`（`Env Credential`，复用 `memory-skill-promoter`，Hub 侧未实现）；Skill 目录包（`SKILL.md` + `references/` + `scripts/`）接收，生成 `hub_local` 候选并走 promote 提 PR                                                                                                                                                                                                                                                                                                     | 后续独立变更                                                                              |
| H4         | 未配 `acktap` 退化为 Web 审批；未接 Paseo 不影响既有功能                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 全程                                                                                      |

已定决策：lease 元数据单独建表，不给 `agent_keys` 加列；ephemeral key 不含 `hub_control`；`ephemeral_token` 仅首次读取返回；代领成员 `private` 的 `hub-memory` 必须审批（命中未过期 Grant 除外）；控制面归属：Hub 作 Bot 模板层（SOUL / AGENTS / skill 挂载 / knowledge loadout / memory 策略）注册中心，Team Collab 做本地实例 + 三方合并，运行时 / 护栏 / 隐私记忆留本地；回流与画像边界：仅回流 `private_skill` + 脱敏 `knowledge` + 打包的 Bot 模板（人工审批走 PR），`MEMORY.md` / `USER.md` / `profiles` / 运行配置不自动回流，`profiles/members/<id>.md` 归属本地，Hub 仅可选下发团队级（`profiles/teams/<slug>.md`）；宿主身份：方案 B（`cdah_env_*` Env Credential，不装 `codevai-hub` 插件、不复用 bridge `gatewayApiKey`）叠加机器与成员身份拆分（`cdah_env_*` 作纯机器凭据只校验 hash + 未归档，调用显式带 `memberId`，团队 Bot 取 `triggeredBy` 回落 `ownerMemberId`，Hub 按 env owner 或 `shared_group_id` 组成员校验不匹配即拒绝，H1 场景另走审批；H1/H3b 统一挂 `/api/agent-hub/env-daemon/team-bots/` 前缀，不改 `app.ts` 全局 JWT 白名单）。

### 控制面（`codevai-hub`）与执行面（`paseo-team-collab`）边界

| 资产 / 字段                                                                                               | 归属                           | 同步与安全约束                                                                                                                               |
| :-------------------------------------------------------------------------------------------------------- | :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- |
| `SOUL.md` / `AGENTS.md` / `Style` / `knowledge` / `skills` 正文                                           | Hub 注册，Paseo 持本地副本     | 通过 `hubBinding`（留存已应用基线 `digest` 与内容快照）+ `content_sha256` 检测更新，本地三方 diff 预览并人工确认后合入，可随时脱离（Detach） |
| `capabilityIntent`（`readOnly` / `canDispatch` / `canMutateWorkspace` / `needsNotify` / `approvalGated`） | Hub 受治理词表                 | 仅作跨端意向声明（不写 `paseoHints`），由 Paseo 版本化适配器在**创建瞬间**翻译为建议初始配置                                                 |
| `enabledBuiltinToolGroups` / `writePolicy` / `defaultAttachmentRole`                                      | `paseo-team-collab`            | 仅创建时取默认建议；**与 Hub 基线更新之间零代码同步通道**（不自动提权，也不静默降级本地设置）                                                |
| `isPrimaryPersonalBot` / `allowedDelegateBotIds` / `allowedProjectKeys` / 预算与护栏 / Paseo 事件订阅     | `paseo-team-collab` 独占       | 蓝图无权声明，完全由本机宿主机裁决                                                                                                           |
| `scope` / 团队所有权 / `maintainerMemberIds`                                                              | `paseo-team-collab`            | 宿主机本地团队协作事实                                                                                                                       |
| MCP 绑定                                                                                                  | 混合（意向在 Hub，解析在本地） | 蓝图按能力/名称声明需求；Paseo 匹配本地端点或 Hub Lease，未配置项进入待办清单                                                                |
| 个人画像（`profiles/members/<id>.md`）                                                                    | `paseo-team-collab`（本地）    | 本地所有、不自动回流 Hub；Hub 仅可选下发团队级画像（`profiles/teams/<slug>.md`），个人画像不经 Hub 同步                                      |
| 主机工作记忆（`MEMORY.md` / `daily/`）                                                                    | `paseo-team-collab`（按主机）  | 就地生成不做跨机强同步；跨设备长期经验由 `hub-memory` 承接                                                                                   |

## 二、`acktap`

| 需求    | 内容                                                                                                                             |
| ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| A1      | `POST /v1/external/approvals`（必带 `Idempotency-Key`）、`GET /v1/external/approvals/{id}?wait=25`。**v1 不做 Callback Webhook** |
| A1 签名 | 新增 `acktap-approval-v2`，把展示载荷哈希纳入手机端签名；旧客户端不投递外部审批                                                  |
| A2      | 上游服务设备 Ed25519 鉴权；事件写入现有哈希审计链，`audit verify` 可校验                                                         |
| A3      | 纯 Go 标准库零依赖；开关默认关闭；不理解上游的模型、知识、Bot 概念                                                               |

A1 要改手机端签名协议，先冻结契约并评估 iOS / Android / Dart 影响，再决定是否继续。

## 三、实施顺序

1. **Phase 1**：`paseo-team-collab` 本地认知层与 5-Tab，零外部阻塞。
2. **Phase 2**：Hub 完成 H3a → `paseo-team-collab` 双向联动。
3. **Phase 3a**：Hub 完成 H1、H2（Web 审批）→ `paseo-team-collab` 内存态 Lease 注入。
4. **Phase 3b**：`acktap` A1–A2 → Hub 的 `acktap` 适配器 → 联调。
