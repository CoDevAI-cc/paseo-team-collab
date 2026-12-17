# 跨仓协作需求单：`codevai-hub` 与 `acktap` 配合接口规范

本文档定义三项目融合演进中，需要 **`codevai-hub`** 与 **`acktap`** 各自独立实现的接口与能力增量。三方必须保持**零强依赖可独立部署**：任意一方未启用另外两方时，原有核心功能仍完整可用。

---

## 一、给 `codevai-hub` 的协作需求单

### 需求 H1：新增交互式短期凭据签发口 `POST /api/agent-keys/lease`

- **背景缺口**：当前 `codevai-hub` 已有 `Agent Key`（支持 `expires_at`、6 域 `scopes`、额度限制）和绑定 Workflow DAG 的 `Run Credential`，但缺少面向共享开发机与 `Team Bots` 的交互式按需领票接口。
- **接口建议**：
  - **认证**：宿主机弱设备凭据（`Env Credential`）+ 可选成员绑定证明。
  - **请求字段**：`member_id`（或 `principal_binding`）、`host_id`、`bot_id`、`blueprint_id`（可选）、`scopes`（最小权限子集，如 `["knowledge"]` 或 `["memory", "llm"]`）、`ttl_sec`（上限 `3600`）、`max_cost_usd`、`purpose`、`process_chain`（可选调用来源说明）。
  - **响应状态**：
    - 命中低危直发策略或仍在有效 Grant 窗口：`200 OK`，返回 `{ status: "issued", lease_id, ephemeral_token, expires_at, granted_scopes, grant_expires_at? }`；
    - 需要人类确认：`202 Accepted`，返回 `{ status: "approval_pending", approval_id, expires_at, provider: "web" | "acktap", message }`，并配套轮询端点 `GET /api/agent-keys/leases/{approval_id}`。
  - **安全硬约束**：签发的 `ephemeral_token` 不可持久化为长效 Key，默认禁止继承超出本次 `scopes` 与 `max_cost_usd` 的能力；代领涉及 `owner_user_id` 私有 `hub-memory`（`private` 作用域）默认必须进入人工审批（除非命中未过期 Grant）。

### 需求 H2：抽象可插拔 `ApprovalProvider` 并新增 `acktap` 适配器

- **设计要求**：`codevai-hub` 不直接耦合手机推送或生物识别硬件，将高危操作审批（含 `lease` 提权、敏感 `hub-steward`/`hub-control` 动作、`human_tasks`）抽象为统一内部接口 `ApprovalProvider`：
  - **默认实现**：`builtin_web`（沿用现有控制台待办与 `confirmation_token`），保证 `codevai-hub` 脱离 `acktap` 仍可独立运行。
  - **扩展实现**：`acktap` 适配器（通过 HTTP 调用 `acktap` 通用审批端点），支持将 Hub 产生的审批请求投递至目标成员手机端，并在 `acktap` 返回 Grant TTL 时在 Hub 侧记录短时授权窗口，避免连续动作重复打扰用户。

### 需求 H3：完善 Team Bots 双向资产联动接口

- **下行读取**：允许经授权的 Paseo 宿主机读取当前成员/团队可见的 `AgentBlueprint`、`AgentStyle` 与 `knowledge_loadout` 摘要，以便在 `paseo-team-collab` 对比差异并初始化或同步 Bot 基线。
- **上行回流**：新增或开放面向受管 Bot 的标准 Skill 目录包接收端点（支持同时提交 `SKILL.md`、`references/*.md` 与人工维护的 `scripts/*`），在 Hub 侧生成 `hub_local` 候选并衔接现有 `promoteAssetToGitSourceAsync` 流程，经团队成员评审后合入 Git 资产源。

### 需求 H4：独立运行红线

- 上述能力在未配置 `acktap` 时必须无缝退化为内置 Web 审批；未接入 Paseo 插件时 `codevai-hub` 自身所有网关、Knowledge、Memory 与 Workflow 功能零影响。

---

## 二、给 `acktap` 的协作需求单

### 需求 A1：抽离通用外部审批原语（`/v1/external/approvals`）

- **背景缺口**：当前 `acktap` 仅支持固定字段的 SSH 签名审批与 `pre_grant`，`codevai-hub` 无法复用其手机生物识别签字与防篡改审计链。
- **接口建议**：
  - **`POST /v1/external/approvals`**：接收上游系统（如 `codevai-hub`）发起的脱敏审批请求，支持 `Idempotency-Key` 防重复创建。
  - **请求展示载荷（脱敏结构化字段）**：`caller_system`（如 `"codevai-hub"`）、`member_id`、`host_label`、`actor_label`（如 `Bot` 或 `CLI` 名称）、`action_type`（如 `"key_lease"` / `"high_risk_tool"`）、`requested_scopes`、`ttl_sec`、`max_cost_usd`、`summary`（人类可读一行摘要）、`process_chain`、`grant_ttl_max_sec`。
  - **决策与回执**：复用现有手机端双硬件密钥（Ed25519 + 生物识别解锁 ECDSA P-256）对规范化摘要签名，支持 `"approve" | "deny"` 二元决策与 `0..3600s` Grant TTL；通过 `GET /v1/external/approvals/{id}`（支持长轮询 `?wait=25`）及可选签名 Callback Webhook 向调用方回传结果与审计摘要 ID。

### 需求 A2：上游服务鉴权与防篡改审计

- 沿用 `acktap` 现有简洁鉴权风格（如专用 Service Device Ed25519 签名或受控 HMAC/Bearer 通道，配合时间戳防重放），所有外部审批请求与手机端 P-256 签名结果统一写入现有哈希链审计日志，支持 `acktap-server audit verify` 离线验真。

### 需求 A3：独立运行红线

- 继续保持 Go 服务端纯标准库零第三方依赖设计。
- 通用外部审批作为可开关的独立协议扩展，不耦合 `codevai-hub` 模型/知识概念或 Paseo 概念；未开启时 `acktap` 原有零改造 SSH 硬件审批与移动/桌面客户端行为零变化。

---

## 三、跨仓实施依赖顺序

1. **阶段一（零阻塞）**：`paseo-team-collab` 先行完成本地认知层（`SOUL + AGENTS + 画像 + 本地知识 + 分层记忆 + Skill 包 + 5-Tab`）。
2. **阶段二（Hub 侧先就绪）**：`codevai-hub` 补齐需求 H3 双向资产接口；`paseo-team-collab` 同步落地双向联动。
3. **阶段三（先 Acktap 后 Hub 再 Paseo）**：`acktap` 落地 A1–A2 通用审批原语 → `codevai-hub` 落地 H1–H2 短期 Lease 与 `ApprovalProvider(acktap)` → `paseo-team-collab` 切换内存态 Lease 注入。
