# Team Bots 2026 认知资产架构与三项目融合方案

> **结论先行**：`Team Bots` 从早期的“单 `SOUL.md` + 单层 `MEMORY.md`”升级为**五层正交认知资产**（人设、规程与画像、只读知识、分层记忆、渐进式技能包）；同时与 `codevai-hub`、`acktap` 坚持**各自零强依赖、可独立运行**，整合时走**枢纽收口模式**——宿主机不落盘长效 `Agent Key`，由 `paseo-team-collab` 在唤醒瞬间向 `codevai-hub` 申请内存态短期 Lease，高危提权或代领个人私有凭据时由 Hub 经 `acktap` 唤醒手机生物识别放行。

早期基础版设计与 Phase 1–3 验收基准见 [team-bots-design.md](team-bots-design.md)；精确 Schema、RPC 与目录契约见 [OpenSpec 提案](../openspec/changes/team-bots-cognitive-and-hub-integration/proposal.md) 及 [技术设计](../openspec/changes/team-bots-cognitive-and-hub-integration/design.md)。

---

## 一、升级目标与 2026 行业对标

| 维度                 | 2026 主流做法                                                | 旧版现状                          | 本次演进方案                                                                                    |
| :------------------- | :----------------------------------------------------------- | :-------------------------------- | :---------------------------------------------------------------------------------------------- |
| **人设与规程解耦**   | `SOUL.md` 管性格语气，`AGENTS.md` 管作业规程                 | 全混在 `SOUL.md` + 硬编码提示词   | 拆为 `SOUL.md` + `AGENTS.md`，服务端安全底线仍硬注入                                            |
| **服务对象画像**     | `USER.md` 记人类偏好与团队分工，避免每次重申                 | 仅成员 `id` 与团队归属            | 宿主机共享成员/团队画像 + Bot 内可选 `USER.md` 局部补充                                         |
| **只读知识库**       | 权威参考文档只读索引、按适用条件按需拉取                     | 硬塞 `MEMORY.md`，无团队共享库    | 对接 `hub-knowledge`（CodeGraph + LLM-Wiki），保留极简本地只读 `knowledge/` 兜底                |
| **记忆分层与隔离**   | 热守则 + 每日日志定期折叠 + 私聊不串群聊                     | `MEMORY.md` + 扁平 `memory/*.md`  | 本地三层（`MEMORY.md` / `daily` / `topics`）+ 团队 Bot `private/<memberId>` 隔离 + `hub-memory` |
| **技能目录包**       | `SKILL.md` + `references/` + `scripts/` 渐进按需加载         | 私有技能单文件全量注入，16KB 截断 | 升级为与 Hub 同构的标准目录包，改索引渐进加载，严禁 Bot 自动写 `scripts/`                       |
| **运行态定时与工具** | 网关数据库托管调度，淘汰易漂移的 `HEARTBEAT.md` / `TOOLS.md` | 已由 Paseo SQLite 与注册表托管    | **坚持不回退引入** `HEARTBEAT.md` / `TOOLS.md`，继续结构化托管                                  |

---

## 二、Bot 2026 资产目录与 5-Tab 信息架构

### 2.1 宿主机数据目录布局

```text
dataDir/
├── usage.sqlite                       # 沿用：Bot 用量与审计台账
├── secrets.json                       # 沿用：本地单机模式 MCP / Webhook 凭据
├── profiles/
│   ├── members/<memberId>.md          # 宿主共享成员画像（个人 Bot 自动继承）
│   └── teams/<teamSlug>.md            # 宿主共享团队画像与分工（团队 Bot 自动继承）
├── knowledge/
│   └── shared/*.md                    # 可选：宿主共享只读参考（无 Hub 单机兜底）
└── bots/
    ├── bots-registry.json
    ├── bots.sqlite                    # 话题、触发记录、evolution 提案、带作用域 FTS5 索引
    └── <botId>/
        ├── SOUL.md                    # 性格、语气、价值观（低频改动）
        ├── AGENTS.md                  # 作业规程、启动例程、协作红线、输出规范
        ├── USER.md                    # 可选：针对该 Bot 的画像局部补充
        ├── MEMORY.md                  # 热工作守则（默认上限 8KB，启动注入）
        ├── memory/
        │   ├── daily/YYYY-MM-DD.md    # 按日情景日志（定期折叠压缩进 MEMORY.md）
        │   ├── topics/*.md            # 专题归档记忆
        │   └── private/<memberId>/*.md # 团队 Bot 成员隔离记忆（禁止注入共享主会话）
        ├── knowledge/*.md             # Bot 私有只读参考（frontmatter 带 when_to_use）
        ├── skills/<skillId>/          # 标准目录包（与 Hub GitOps 同构，按需读取）
        │   ├── SKILL.md
        │   ├── references/*.md
        │   └── scripts/*              # 仅人工维护，严禁 Bot 自动写入
        └── avatar.*
```

### 2.2 资产读写权限矩阵

| 资产层                                           | 人类维护       | Bot 直接写入   | Bot 进化提案                                  | 共享主会话注入                         |
| :----------------------------------------------- | :------------- | :------------- | :-------------------------------------------- | :------------------------------------- |
| **`SOUL.md` / `AGENTS.md`**                      | 支持           | 禁止           | `soul` / `agents` 提案，审批后落盘            | 按需注入                               |
| **共享成员 / 团队画像**                          | 支持           | 禁止           | 禁止自动改，人工在设定区编辑                  | 个人继承本人；团队继承团队图谱         |
| **本地 `knowledge/`**                            | 支持           | 禁止           | `knowledge` 建议提案，审批后写入              | 仅注入 `when_to_use` 索引              |
| **`MEMORY.md` / `daily` / `topics`**             | 支持           | 支持           | 无需走提案                                    | 注入热守则 + 近 1–2 天摘要             |
| **团队 Bot `memory/private/<member>`**           | 所属成员可读写 | 仅个人线程可写 | 禁止                                          | **绝对禁止**进共享主会话               |
| **私有 `skills/<id>/SKILL.md` 与 `references/`** | 支持           | 禁止直接写     | `private_skill` 提案，审批后落盘并可推 Hub PR | 仅注入索引（可选 `always_load`）       |
| **私有 `skills/<id>/scripts/`**                  | 支持           | **严格禁止**   | **严格禁止**                                  | 执行受 `writePolicy` 与 Paseo 审批拦截 |

### 2.3 工作台右侧 5 大正交 Tab

取代早期平铺的 `Soul | 记忆 | MCP | 技能 | 触发`，旧路由参数自动映射兼容：

| 新 Tab   | 承载内容                                                                                              | 映射来源（兼容旧链接） |
| :------- | :---------------------------------------------------------------------------------------------------- | :--------------------- |
| **设定** | `SOUL.md`、`AGENTS.md`、继承画像预览与 `USER.md` 补充、Hub `Blueprint`/`Style` 基线                   | 原 `soul`              |
| **知识** | `hub-knowledge`（CodeGraph + LLM-Wiki 绑定）+ 本地只读 `knowledge/` 索引管理                          | 新增                   |
| **记忆** | `MEMORY.md` / `daily` / `topics` / `private` 策略、定期折叠、本地 FTS 搜索、`hub-memory`              | 原 `memory`            |
| **能力** | 宿主机 Skills + 私有 Skill 目录包（含一键推回 Hub PR）、MCP 服务器（含 `knowledge` 角色）、内置工具组 | 原 `skills`、`mcp`     |
| **运行** | 定时与事件触发、Webhook、预算/写策略护栏、Hub JIT Lease 授权状态                                      | 原 `triggers`          |

---

## 三、三项目“各自独立 + 有机整合”架构

### 3.1 独立边界与融合职责

| 项目                    | 独立运行（零外部依赖）                                             | 有机整合职责                                                                                                    | 需补齐演进能力                                                                                                     |
| :---------------------- | :----------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| **`paseo-team-collab`** | 跑完整本地 5 层 Bot、本地 `SecretStore` 与 Paseo 原生审批卡        | 协作画像与执行消费端；`agent.open.before` 向 Hub 领**内存态短期 Lease**，长效 Key 不落盘                        | 本地认知层升级、Hub 双向联动与 Skill 回推 PR、内存态 Lease 注入                                                    |
| **`codevai-hub`**       | 独立提供 LLM/MCP 网关、CodeGraph/Wiki、L0–L3 记忆与 Web 控制台审批 | 资产、知识、长期记忆与凭据控制面；托管上游长效密钥，评估风险后签发短期 Lease；审批通道抽象为 `ApprovalProvider` | 新增 `POST /api/agent-keys/ephemeral`、`ApprovalProvider`（默认 Web，`acktap` 适配器后置）、Team Bots 只读基线接口 |
| **`acktap`**            | 独立运行零改造 SSH 硬件生物识别门禁与防篡改审计链                  | 人类硬件审批触达面；处理高危授权与共享机代领个人私密凭据的手机 P-256 签字与 Grant TTL                           | 抽离通用外部审批原语（`POST /v1/external/approvals` 等），保持纯 Go 零依赖且不耦合任何业务资产                     |

### 3.2 枢纽收口模式与零落盘授权时序

共享开发机仅保存宿主机弱设备身份，不在 `.mcp.json`、环境变量或 `SecretStore` 长期落盘高权限 `Agent Key`。Bot 唤醒需要访问 Hub 资源时按如下时序领票：

```mermaid
sequenceDiagram
    participant Host as "Paseo 宿主机 (paseo-team-collab)"
    participant Hub as "codevai-hub 控制面"
    participant Acktap as "acktap 审批服务"
    participant Phone as "成员手机 (P-256 生物识别)"

    Host->>Hub: "POST /api/agent-keys/ephemeral (设备凭据 + memberId + botId + scopes + ttl)"
    alt "低危配额内只读 (如 hub-knowledge)"
        Hub-->>Host: "直接签发短期 Ephemeral Token (仅驻留内存)"
    else "高危提权或代领个人 private hub-memory (无有效 Grant)"
        Note over Hub,Phone: "Phase 3a 由 Hub 内置 Web 审批；以下 acktap 链路为 Phase 3b"
        Hub->>Acktap: "POST /v1/external/approvals (脱敏摘要 + 调用链 + ttl + max_cost)"
        Acktap->>Phone: "APNs/FCM 唤醒审批卡片"
        Phone-->>Acktap: "生物识别 P-256 签字放行 + Grant TTL"
        Acktap-->>Hub: "长轮询返回 approved 及 grant_ttl_sec"
        Hub-->>Host: "签发短期最小权限 Ephemeral Token (仅注入进程内存)"
    end
    Host->>Hub: "携带 Ephemeral Token 调用 /mcp/servers/hub-knowledge 或 hub-memory"
```

### 3.3 三级降级矩阵

| 运行模式                            | 知识来源                                                       | 长期记忆                                                        | 凭据与审批                                                                       |
| :---------------------------------- | :------------------------------------------------------------- | :-------------------------------------------------------------- | :------------------------------------------------------------------------------- |
| **Standalone（无 Hub、无 Acktap）** | 本地 `knowledge/` + 当前工作区文件                             | 本地 `MEMORY.md` + `daily` / `topics` / `private` + SQLite FTS5 | 本地 `SecretStore` + Paseo 原生审批弹窗                                          |
| **Connected（仅 Hub，无 Acktap）**  | `hub-knowledge`（CodeGraph + LLM-Wiki）+ 本地私有 `knowledge/` | 本地热守则 + `hub-memory`（L0–L3）                              | 宿主机向 Hub 领短期 Lease；高危审批走 Hub 内置 Web/Steward 控制台                |
| **Full Zero-Trust（Hub + Acktap）** | 同 Connected                                                   | 同 Connected                                                    | 宿主机零长效 Key 落盘；高危提权或私人记忆代领由 Hub 经 `acktap` 手机生物识别放行 |

---

## 四、三阶段演进路线与不做清单

### 4.1 交付路线

1. **Phase 1 — `paseo-team-collab` 本地认知层升级（零外部阻塞）**：落地 `SOUL.md` + `AGENTS.md`、共享成员/团队画像、本地只读 `knowledge/`、三层记忆与团队隐私隔离、标准私有 Skill 目录包渐进加载、工作台 5-Tab 重组及扩展进化目标。
2. **Phase 2 — `paseo-team-collab` 与 `codevai-hub` 双向联动**：补 `MCP role: "knowledge"`、Hub 一键接入与 `Blueprint`/`Style`/`knowledge_loadout` 同步、成熟私有 Skill / 进化提案人工一键推回 Hub 提团队 PR。
3. **Phase 3a — 内存态 Lease + Hub Web 审批**：`codevai-hub` 落地 `POST /api/agent-keys/ephemeral` 与 `ApprovalProvider`（默认 `builtin_web`）→ `paseo-team-collab` 切换内存态 Lease 注入。不依赖 `acktap`。
   **Phase 3b — 接入 `acktap`**：`acktap` 冻结并实现通用外部审批契约（长轮询，v1 无 Webhook）→ `codevai-hub` 增加 `acktap` 适配器与 Grant 缓存。

### 4.2 不做清单

- 不在 `paseo-team-collab` 自建 AST 代码图谱、Wiki 编译管线或向量检索服务。
- 不引入已淘汰的 `HEARTBEAT.md` 或 `TOOLS.md` 文本清单。
- 不允许任何 Bot 自动写入 `scripts/`、共享成员/团队画像或只读 `knowledge/`（一律经提案由人类确认）。
- 不允许因为整合而破坏三个项目各自的独立部署能力。

---

## 五、Bot 工作台持久化与常驻控制条（批次一）

- **设备偏好 `botWorkbenchUi` 命名空间**：扩展 `SidebarDevicePreferencesSchema`（保持 `version: 1`，每字段 `.catch().default()`），持久化 4 项工作台交互状态：
  - `lastThreadByBot`：打开 Bot 时按 `显式 threadId → lastThreadByBot → 紧急 → 首个` 解析，在工作台切换/新建话题时写入；失效或已归档 ID 自动回退兜底，不因未读角标抢跳当前话题。
  - `draftByThread`：按 `hostId:botId:threadId` 键持久化未发送草稿，发送成功后立即清除，LRU 上限 50 条。
  - `inspectorTabByBot`：按 Bot 记忆右侧 Inspector Tab（默认为 `setup`）。
  - `splitWidth`：全局记忆桌面端工作台容器宽度（`240–4096`，默认 `1200`；`< 1100` 时 Inspector 自动切换浮层抽屉）。
- **Composer 常驻模型与写入策略芯片**：在 composer 上方常驻渲染模型 chip（`bot-composer-model-chip`，复用 `shared/bot-model-picker.ts` 切换默认模型并创建 rollover 新话题）与写入策略 chip（`bot-composer-mode-chip`，更新 `guardrails.writePolicy` 并调用 `updateBotThread` `syncWritePolicyMode` 同步活跃线程）；顶部漂移横幅保留作状态提醒。
- **原生会话直达入口**：在工作台 `⋯` 话题操作菜单中提供「原生页面打开」（`navigation.openAgent`），无论是否渲染 `AgentChat` 均可直接跳转到该线程底层 Agent 会话。

---

## 六、工作台 Composer 挂载协同 Bot（批次二）

- **交互链路**：composer 控制栏提供 `+ Bot` 挂载入口 → 点击打开可搜索同宿主机 Bot 选择弹窗（自动排除当前 Bot 自身）→ 选中后在输入区上方以可移除 `@handle` pill 展示 → 发送时先调用 `setAgentBots`（与 `getAgentBots` 已有挂载合并）写入当前线程 `agentId`，再将未手写的 `@handle` 前缀注入消息文本通过 `sendBotMessage` 发出，发送成功后清空待挂载 pill。
- **协议复用**：完全复用现有 `setAgentBots` / `sendBotMessage` RPC 与 `server/bot-delegation.ts` Phase-2 委派深度/权限守卫，未改动 `send` 基础协议字段。

---

## 七、Harness Curator 闭环自优化与可观测工具增强

- **定位与目录资产（`server/bot-templates/harness-curator/`）**：提供面向 Team Bots 的周级 Harness 评测与提案种子模板，包含 `SOUL.md`、`AGENTS.md`、4 个渐进式技能包（`trace-diagnosis`、`harness-propose`、`regression-eval`、`pareto-select`）以及与检查器一一对应的 36 题固定回归集（`skills/regression-eval/references/regression-set.md` 与 `checkers.md`）。自身资产改动走 `bot_propose_evolution` 审批，跨 Bot 优化仅交付证据包与可回滚 diff。
- **工具化采集链路（替代直读 `usage.sqlite`）**：`AGENTS.md` 第 1 步「采集」统一改由只读内置工具拉取全量事实，不再直接查询 `usage.sqlite`：
  1. `bot_usage_turns(days, limit<=200, minCostUsd?, failedOnly?)`：按时间窗、Bot 归属（`personal` 仅限 `ownerMemberId`）与允许工作区过滤 `turn_events`，按 `cost_usd` 降序返回明细及过滤后总数 `total`（不受 `limit` 截断）；
  2. `bot_usage_summary(groupBy="member" | "bot" | "model")`：`groupBy="bot"` 按 `workspace_id` 的 `bot:` 前缀聚合为 `byBot`（非 Bot 工作区归入 `"non-bot"`），保持既有作用域与工作区白名单守卫；
  3. `bot_audit_recent(limit<=500)`：上限从 50 提升至 500（同步放宽 `personal` / 项目白名单作用域拉取上限）；
  4. `bot_recent_work_digest(maxItems<=500)`：`maxItems` 上限升至 500，`UsageLedger.queryWorkDigest` 解除 `100` 行硬截断并改为按 `maxItems * 2` 扫描，返回的 `correctionsAndFailures` 与 `recentHighlights` 在源行含 `turn_id` 时携带 `turnId`。
- **调度时区与 `nextRunAt` 语义**：
  - `BotScheduleSchema` 新增可选 IANA 时区字段 `timezone`（工具层使用 `Intl.DateTimeFormat` 校验非法时区并报错，Schema 层不抛异常）；
  - `shared/bots.ts` 抽出 `matchesSimpleCronParts(expr, parts)`，`matchesSimpleCron(expr, date)` 保持导出并改用本地分量转发调用；`BotScheduler.isScheduleDue` 在存在 `schedule.timezone` 时通过 `Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", ... }).formatToParts` 取分量求值，未配置时沿用宿主本地时区；
  - `bot_manage_schedule` 的 `list` 与 `upsert` 返回 `effectiveTimezone`（`schedule.timezone ?? 宿主默认时区`）和带偏移的 ISO 8601 `nextRunAt`（`cron` 从下一整分钟起最多步进 10080 分钟匹配，未命中返回 `null`；`interval` 为 `lastTriggerAt + intervalMinutes`，无触发记录返回 `null`）。
- **派发前台可见性约束**：`bot_dispatch_agent(action="create")` 调用 `wsRef.agents.create` 时显式传入 `background: false`，防止被调起的回归评测或协作子会话继承 Bot 自身的后台隐藏属性。
