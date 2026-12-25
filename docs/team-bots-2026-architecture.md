# Team Bots 2026 认知资产架构与三项目融合方案

> **结论先行**：`Team Bots` 从早期的“单 `SOUL.md` + 单层 `MEMORY.md`”升级为**七层正交认知资产**（共享画像、`USER.md` 局部画像补充、分层记忆、`SOUL.md`、`AGENTS.md`、私有技能包、只读知识库）；同时与 `codevai-hub`、`acktap` 坚持**各自零强依赖、可独立运行**，整合时走**枢纽收口模式**——宿主机不落盘长效 `Agent Key`，由 `paseo-team-collab` 在唤醒瞬间向 `codevai-hub` 申请内存态短期 Lease，高危提权或代领个人私有凭据时由 Hub 经 `acktap` 唤醒手机生物识别放行。

早期基础版设计与 Phase 1–3 验收基准见 [team-bots-design.md](team-bots-design.md)；精确 Schema、RPC 与目录契约见 [OpenSpec 提案](../openspec/changes/archive/2026-12-17-team-bots-cognitive-and-hub-integration/proposal.md) 及 [技术设计](../openspec/changes/archive/2026-12-17-team-bots-cognitive-and-hub-integration/design.md)。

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

### 2.2 七层分界与资产读写权限矩阵

| 层                                           | 存储                                                                  | 作用域                           | 谁能改                                                    | 自动优化 | 存什么（正例）                                                                              | 反例（不放这里）                                     |
| :------------------------------------------- | :-------------------------------------------------------------------- | :------------------------------- | :-------------------------------------------------------- | :------- | :------------------------------------------------------------------------------------------ | :--------------------------------------------------- |
| **`shared profile` (member/team)**           | `profiles/members/<id>.md`、`profiles/teams/<slug>.md`                | 跨 Bot（成员/团队所有 Bot 共享） | 仅本人/团队成员在 UI 手动                                 | 禁止提案 | owner 身份、时区、语言、决策与协作偏好、展示/交付基线                                       | Bot 人设、操作规程、会话事实                         |
| **`USER.md` (`user_override`)**              | `<bot>/USER.md`                                                       | 单 Bot 私有                      | 本人手动 + `bot_propose_evolution target='user_override'` | 新增支持 | 仅「本 Bot 对共享 profile 的私有覆写/补充」（专用输出偏好、特定项目上下文）                 | 重复共享 profile 已有事实；Bot 自身规程              |
| **`MEMORY.md` (+ `memory/daily`, `topics`)** | `<bot>/MEMORY.md`、`memory/*.md`（含隔离 `private/<id>`）             | 单 Bot（`private` 按成员隔离）   | 本人手动 + `bot_memory_write` 直写（免审批）              | 自动直写 | 活跃上下文、项目快照、偏好去重合并；`daily` 日志；`topics` 专题                             | 静态规则（升 soul/agents）；稳定参考（升 knowledge） |
| **`SOUL.md` (`soul`)**                       | `<bot>/SOUL.md`                                                       | 单 Bot                           | 手动 + `target='soul'`                                    | 已支持   | 角色身份、沟通风格、价值观、判断立场、红线                                                  | 启动例程、工具清单、SOP、会话事实、owner 事实        |
| **`AGENTS.md` (`agents`)**                   | `<bot>/AGENTS.md`                                                     | 单 Bot                           | 手动 + `target='agents'`                                  | 已支持   | 启动例程、协作/委派协议、工具用法约定、验证门禁、输出格式                                   | 人设、owner 事实、静态参考、单类任务 SOP             |
| **`private_skill`**                          | `<bot>/skills/<id>/SKILL.md` + `references/*.md`（`scripts/` 仅人写） | 单 Bot                           | 手动 + `target='private_skill'`                           | 已支持   | 可复用多步 SOP / playbook（frontmatter `name`/`description`）                               | 一次性任务步骤；全局政策；静态事实                   |
| **`knowledge`**                              | `<bot>/knowledge/<slug>.md`                                           | 单 Bot（按需加载）               | 手动 + `target='knowledge'`                               | 打通触发 | 稳定只读参考：架构事实、运行手册、表结构/命令/路径速查（frontmatter `title`/`when_to_use`） | 易变日志（`memory/`）；人设/规程                     |

- **路由判定顺序**：① owner/team 事实 -> `shared profile`（人写，禁提案） ② 本 Bot 对 owner 的私有补充 -> `user_override` ③ 易变上下文/日志/偏好 -> `MEMORY.md` / `memory/` ④ 「我是谁 / 怎么说话 / 什么不能做」 -> `soul` ⑤ 「每回合怎么干 / 用什么工具 / 什么门禁」 -> `agents` ⑥ 「某类任务多步操作手册」 -> `private_skill` ⑦ 「查得到、少变的参考事实」 -> `knowledge`。
- **隔离红线**：`memory/private/<memberId>/` 禁止注入共享主会话；`skills/<id>/scripts/` 与共享 `profiles/` 严禁 Bot 直接写入或发起提案。

### 2.3 工作台 `Tasks` 侧栏与页内 6 分区 Bot 设置

右侧抽屉收敛为纯 **`Tasks`** 侧栏（顶条仅保留 `Tasks (N)`、`↗ 单开`、`×`）。点击顶栏 `[⚙]` 进入页内全宽 6 分区设置视图（桌面端左侧 `180px` 导航栏 + 右侧编辑区，移动端自动折行；非 `<Modal>`）。`BotEditorModal` 仅承担「新建 Bot 向导」，编辑态常规字段（不含重复的 Memory Mode / MCP 模板）迁至 `BotGeneralSettingsPanel`：

| 分区     | 承载内容                                                                                                   | 映射来源（兼容旧链接）                                                      |
| :------- | :--------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------- |
| **常规** | 头像/颜色、名称/简称、Scope/Team、Auto-attach、默认角色、Plan Gate、Primary/Hidden、委派白名单、模型与路由 | `general`、`edit`、`settings`                                               |
| **设定** | `SOUL.md`、`AGENTS.md`、继承画像预览与 `USER.md` 补充、Hub `Blueprint`/`Style` 基线                        | `setup`、`soul`、`agents`、`profile`、`blueprint`、`evolution`、`proposals` |
| **知识** | `hub-knowledge`（CodeGraph + LLM-Wiki 绑定）+ 本地只读 `knowledge/` 索引管理                               | `knowledge`                                                                 |
| **记忆** | `MEMORY.md` / `daily` / `topics` / `private` 策略、定期折叠、本地 FTS 搜索、`hub-memory`                   | `memory`                                                                    |
| **能力** | 宿主机 Skills + 私有 Skill 目录包（含一键推回 Hub PR）、MCP 服务器（含 `knowledge` 角色）、内置工具组      | `capabilities`、`mcp`、`skills`                                             |
| **运行** | 定时与事件触发、Webhook、预算/写策略护栏、Hub JIT Lease 授权状态                                           | `runtime`、`triggers`                                                       |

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

## 五、Bot 工作台持久化、手动 Primary 与原生聊天控制（批次一 / Phase 1 修订）

- **设备偏好 `botWorkbenchUi` 命名空间**：扩展 `SidebarDevicePreferencesSchema`（保持 `version: 1`，每字段 `.catch().default()`），持久化 4 项工作台交互状态：
  - `lastThreadByBot`：进入 Bot 默认按 **上次活跃线程优先** 解析——`prev（仅工作台已挂载同 targetKey 刷新时保留当前线程）→ 显式 requestedThreadId → 有效 lastThreadByBot → Primary 线程 → 紧急 → 首个活跃`；在工作台切换/新建话题及手动设为 Primary 成功后同步写入，失效或已归档 ID 自动回退兜底。紧急提醒角标与 `InboxSheet` 待处理项仍通过显式 `threadId` 直达紧急话题。
  - `draftByThread`：按 `hostId:botId:threadId` 键持久化未发送草稿，发送成功后立即清除，LRU 上限 50 条。
  - `inspectorTabByBot`：按 Bot 记忆右侧 Inspector Tab（默认为 `setup`）。
  - `splitWidth`：全局记忆桌面端工作台容器宽度（`240–4096`，默认 `1200`；`< 820` 时 Inspector 自动切换浮层抽屉）。
- **手动切换 Primary 线程与不变量（`server/bot-memory.ts`、`server/bot-runtime.ts`、`shared/bot-contracts.ts`）**：
  - **SQLite v5 唯一索引**：`bots.sqlite` schema 升级至 `5`，迁移时在 `BEGIN IMMEDIATE` 事务内清除已归档行 `is_primary` 并对同 Bot 多余活跃 Primary 按 `(kind = 'human') DESC, last_activity_at DESC, created_at DESC, thread_id ASC` 去重后创建局部唯一索引 `idx_bot_threads_single_primary ON bot_threads(bot_id) WHERE is_primary = 1 AND archived_at IS NULL`。
  - **RPC 与原子切换**：复用 `team_collab.bots.thread_update.request`（`setPrimary: z.boolean().optional()`）；后端先完成 `assertCanEdit` 鉴权与活跃状态校验（放开 `human` / `schedule` / `delegation` 各类活跃话题），再在 `BEGIN IMMEDIATE` 事务内原子切换（`setPrimary: true` 分两步降级旧 Primary 并提升目标话题；`setPrimary: false` 置 `is_primary = 0` 并同步清空 `bot.primaryAgentId`）；客户端强制校验 `res.ok && res.thread?.isPrimary === nextPrimary`，防止旧版 daemon 静默忽略后弹出假成功提示。
  - **允许 0 Primary 与路由防串台**：取消/归档/删除/批量归档/软归档恢复 Primary 后均不再自动回退提升其他话题，允许 Bot 长期保持 0 个 Primary 并同步清空 `bot.primaryAgentId`；`batchArchiveThreads`（`archiveThreadsBatch`）仍保护活跃 Primary 不被批量归档，仅修复缺失同步。未指定 `threadId` 的人类入站优先走当前 Primary（无 Primary 时复用最近活跃 `human` 线程或新建 `isPrimary: false` 线程），配置 `threadMode: "primary"` 的定时/事件触发器在无 Primary 时 fail-closed 报错跳过；`threadMode: "dedicated"` 的定时/事件话题被设为 Primary 后仍可正常触发；在途 `bot_dispatch_agent` 回传走 `sendAutomatedMessage(..., { threadId, strictThreadId: true })`（源线程已归档则记失败），`bot_delegations` 回传按原 `callerAgentId` 直投（若 `callerBotId` 对应的调用方 Bot 线程已软归档或不存在则跳过发送并经 `failDeferredParentOnCallbackFailure` 失败收口），两者均不会串台到新 Primary。
  - **团队 Bot 隐私隔离实时生效**：`BotMemoryStore.createBotMemoryTools` 接收动态 `BotMemoryAccessProvider`，每次调用 `bot_memory_read` / `bot_memory_write` / `bot_memory_search` 时实时通过 `resolveThreadMemoryAccess` 查询数据库最新 `isPrimary` 状态（私有话题升为 Primary 后无需重启即刻落入共享隔离约束），并保留对空闲团队 Bot Agent 的 best-effort `reloadManagedAgentIfIdle()` 提示词刷新。
- **模型与权限控制分工**：工作台复用 Paseo 原生 `<AgentChat>` 处理当前会话的模型与权限切换，不再在输入框下方叠放自绘常驻控件条；Bot 持久默认模型与护栏策略统一由顶栏模型入口、Bot 编辑器与 Inspector 面板管理，仅在发生偏离时显示顶部漂移横幅。
- **原生会话直达入口**：在工作台 `⋯` 话题操作菜单中提供「原生页面打开」（`navigation.openAgent`），无论是否渲染 `AgentChat` 均可直接跳转到该线程底层 Agent 会话（从而查看完整宿主 Composer Pills 等原生标签页能力）。
- **移动端紧凑工作台（`layout.compact`）**：
  - **动态宿主标题**：`index.client.tsx` 为 `team-collab-bot-workbench` 注册函数式 `title`，按 `params.botName → getCachedBotName(hostId, botId) → bots.workbenchTitle` 回退；`client/host-registry.ts` 在 `listBots`、`getBot`、`fetchSnapshot`、`openHostBotWorkbench` 与工作台加载后自动写入名称缓存，各跳转入口同步透传 `botName`。
  - **单行 44pt 控制栏 + 弹窗**：取消重复身份大头与常驻模型/预算胶囊，改为左侧 `24pt` 迷你头像（带 `7×7` 状态点，点击打开 Bot 概览/预算/设置弹窗并承接团队归属提示）、中间 `flex: 1` 话题选择器、右侧常显 `36×36` 的 `[+]` 与 `[⋯]`；`[⋯]` 菜单固定分为「当前话题操作」与「Bot 设置与运行」两段。
  - **双Tab + 齿轮入口**：原 3 项分段收敛为 `对话 / 任务 (N)` 两项加右侧 `[⚙]`（有待审演化提案时亮提示点），进入页内响应式 6 分区设置视图；`[⋯]` 菜单仅保留纯线程操作。
  - **单条互斥 Context Ribbon（≤34pt）**：仅在 compact 聊天页按优先级最多渲染一条：阻断告警（已归档 / 熔断 / 隐藏） > 可收尾 `readyToArchive`（不再叠渲染关联任务条） > 进行中关联任务（`32pt`，列表图标替代文字前缀） > 次级描边 Model Drift（`Switch` / `切新话题` + `[×]` 按 `threadId::configuredSummary` 本会话记住关闭）。被高优条占位的 Model Drift 或更严格的 Mode Drift 统一收拢为 `[⋯]` 右上角红点及菜单操作。
  - **软键盘收拢**：非 Web 端且处于 `chat` Tab 时防御性监听 `Keyboard.addListener`（缺失时安全降级），键盘弹起时隐藏主/二级 Tab 栏与 Context Ribbon（顶部仅留 44pt 控制栏），收起后恢复；桌面端（`!layout.compact`）布局不变。

---

## 六、协同 Bot 挂载范围与委派分工（批次二修订）

- **人类 Agent 与托管 Bot 的分工**：人类工作区 Agent 的原生输入框继续保留 `AgentBotComposerItem`（`+ Bot` 入口 → 选择器 → 写入 `team-collab.attachedBots` 元数据与 `@handle`）。托管 Bot 会话因服务端 `server/bot-delegation.ts`（`setAgentBots`）禁止自身被挂载，跨 Bot 协同统一由配置项 `allowedDelegateBotIds` 与 `team_bot_delegate` 工具驱动；工作台曾加装的冗余 `+ Bot` 控制条与弹窗已移除。
- **委派线程隔离与键分区（`server/bot-runtime.ts`、`server/bot-delegation.ts`、`server/bot-task-service.ts`）**：
  - **去标题兜底与模式分区**：`ensureDelegationThread` 彻底移除 `t.title === delegationTitle` 匹配，仅按确定性 `threadId` 与按模式分区的 `sourceAgentRef` 复用（`reuse_caller` 为 `<hostId>:<callerAgentId>` 且排除 `thr_del_tsk_*`；`per_task` 为 `<hostId>:<callerAgentId>|task:<taskId>` 并用 `lastIndexOf("|task:")` 精确截取；`new_thread` 为 `<hostId>:<callerAgentId>|new` 且每次强制分配唯一随机 `thr_del_<12hex>`，随机生成最多重试 8 次）。Plan Gate 显式使用 `threadMode: "reuse_caller"`。
  - **确定性线程键与预分配时序**：`reuse_caller` 键为 `thr_del_<sha256(botId:callerAgentId).slice(0,12)>`；`per_task` 键为 `thr_del_tsk_<sha256(botId:taskId).slice(0,12)>`（天然满足 `resolveBotThreadKind`，并统一复用 `botThreadTaskAutoArchiveHours` / `guardrails.taskAutoArchiveHours`（默认 `24h`，`0` 关闭）驱动的 `auto_stale` 清理/复活：游标分页扫描、关联任务全终结且冷却届满、`agents.list` 失败 fail-closed、置顶/运行态/委派/派发护栏、`BEGIN IMMEDIATE` `archiveStaleDelegationThreadsBatch` 二次校验防 TOCTOU，并写入 `bot.thread.auto_archived_stale_delegation` 审计事件）。`team_bot_delegate` 严格在建线程前执行 `validateDelegationTaskRefs`（返回 `{ spawnsChild, existingTaskId }`），拦截非法/无权/超深任务引用且不留孤儿线程；Bot→Bot `auto`、显式 `per_task` 未传 `taskId` 或跨 Bot 传入上游父任务触发 `spawnsChild = true` 时，先预分配 `preallocatedTaskId`（`tsk_<16hex>`）作为线程键并透传给 `ensureTaskForDelegation`。若无 `BotTaskService`，仍按预分配键隔离建线程；若 `ensureTaskForDelegation` 在新建空线程后抛错，优先调用 `archive()` 并标 `paseo_archived`，无 `archive()` 或调用失败时通过 `archiveThreadWithPrimaryFallback(..., reason: "auto_stale")` 清理。
  - **并发合并与复活保护**：`BotRuntime.inFlightDelegationThreadById` 按 `${botId}:${deterministicId}` 包裹完整确定性解析分支（活跃匹配 + `auto_stale` 复活 + 新建），防止同键并发首次命中重复创建 Agent；`pendingOpenContextByThreadId` 使用单一 `pendingEntry` 并在 `finally` 按引用相等删除。`auto_stale` 复活统一调用 `inspectManagedAgentRefreshState`，检测到 `deleted || archivedAt` 时调用 `handleManagedAgentArchived` 并转入新建替代线程。
  - **委派回调可靠性与任务里程碑回传（`bots.sqlite` `v16`，PR-B/C/D/E/F 收拢后现状）**：
    - **活跃派发挂起与快 Worker/重启恢复/双超时**：`handleBotTurnAfter` 在 `completed` 分支同时检查活跃子委派、`bot_dispatches`（`source_thread_id = del.botThreadId`、`status = 'running'`、`notify_on_complete = 1`）、内存待消费唤醒集 `pendingWakeupDispatchIdsByThread`（由 `BotRuntime.setDispatchWakeupHooks` 登记、`agent.turn.before` 清空，防止快 Worker 在首轮结束前完成导致提前结单）与活跃原生 `create_agent` 子节点（经 `inspectActiveNativeChildrenForDelegation` 扫描 `bot_task_links` `kind='agent'`、`parentAgentId === del.botAgentId` 及父 Bot `waitingOn > 0`/`localWaitingOn > 0`/后台任务；排除所有运行中 `bot_dispatches` 避免 `notifyOnComplete=false` 阻断结单；子节点 `pendingPermissions > 0` 时父委派切为 `waiting_permission`）；`handleDispatchWakeupUnavailable` 同样感知活跃原生子节点避免误标 `failed`。`sweepActiveDelegations`（首次 `capturePaseo` 与 60s `onTick` 执行；仅在 `runningDelegations.length === 0 && listAllRunningDispatches(1).length === 0` 时早退）复用共享 `server/bot-sweep-helpers.ts`，并联动 `BotRuntime.sweepOrphanRunningDispatches`（另由 `BotScheduler.tick()` 兜底调用并按 `orphanSweepCount` 与 `lastOrphanSweepMs` 同 tick 去重，依赖部分索引 `idx_bot_dispatches_running`）扫尾全表孤儿 `running` `bot_dispatches`：目标 Agent 支持精确 ID、>=6 位唯一前缀（兼容 8 位短 ID）及 `refresh()` 二次核验（`uncertain` 临时错误跳过，兼容 `no matching agent`）；若 `!notifyOnComplete`、源 Bot/源线程缺失或已归档、跨 Bot、源线程为已结案 `delegation`、或源 Agent 确认已归档/缺失，则静默收敛（写终态、`deliveryGate.claimBotDispatchDelivery`、`markTaskLinksTerminalAt`，不发消息、不跨路由 Primary、不写 `failed` trigger run），源 Agent 探针返回 `uncertain` 时跳过不丢唤醒；其余存活 `human`/`schedule` 源线程按单条 `dispatchId` 精确唤醒（`handleDispatchedAgentClosedOrArchived` 新增可选 `options.dispatchId` 防误伤同目标多条派发）。委派回调（`trigger_id` 为 `dispatch:*`）在 `countAutoRunsSince` 与 `checkAutoRunGuardrailsForSource(..., { skipHourlyRateLimit: true })` 中与 `maxAutoRunsPerHour` 解耦，避免正常回调反熔断 Bot，同时继续严格受 `pausedByGuardrail`（`blocked_paused`）与 `dailyBudgetUsd`（`blocked_budget`）阻断。`sweepActiveDelegations` 还包含原生子节点异常收口分支（父回合曾因 `suspendedNativeChildrenByDelegation` 挂起且全部记录子节点已处于 `closed`/`archived`/`failed`/`error`/丢失态时，在父线程 `closed` 或经过 15s 宽限期后直接收口为 `failed`）及双超时边界：45 分钟停滞仅在无任何活跃对象（无活跃子委派、无 `initializing`/`running`/等待权限 Worker、无活跃原生子节点、无待消费唤醒且 Bot 线程 `idle` 或 `closed`）时判 `failed`；`sweepActiveDelegations` 将 `closed` Bot 线程视为非死亡（`botMissingOrArchived` 仅检查 `!liveBot || archivedAt`，有存活 Worker 时不动，零活跃对象时经 `botIsIdleOrClosed` 回落至 45 分钟停滞规则，且 `agent.close.after` 仅调 `releaseAgentRuntimeState` 清理内存态，仅 `agent.archive.after` 调 `handleAgentArchived` 取消委派）；2 小时总上限到期以 `status = 'completed'` 结单，写入离散状态列 `outcome_kind = 'timeout'`（写路径不再追加 `TIMEOUT:` 前缀；具名常量 `LEGACY_DELEGATION_TIMEOUT_PREFIX` 位于 `shared/bots.ts:442`，`server/bot-memory.ts`（`:1339`、`:4744`）为内联字面量 SQL `LIKE 'TIMEOUT:%'` / `LIKE 'TIMEOUT: still in progress%'` 只读兼容匹配）并提示后续进展走 `[Bot Task Update]`。
    - **完结后任务里程碑去重回传**：`BotTaskService.setDelegationTaskTransitionHook` 挂载于单一私有 helper `notifyDelegationTaskTransitionIfNeeded`，仅在任务状态真正跃迁至 `waiting`/`blocked`/`done`、当前任务无活跃委派且非自回环/非归档 caller 时，按单列 `last_notified_task_status` 原子 CAS 去重向最新一条已完结委派发起方投递 `[Bot Task Update]`（结单瞬间同步回填当前里程碑状态防止重复；保留 `shortcut:` 注释记录暂不加硬计数上限）。
    - **离散状态列、`OneShotDeliveryGate` 与独立退避通道（`CallbackDeliveryChannel`）**：`bot_delegations` 已一次性升级为 `v16`（新增 `outcome_kind`、`callback_retryability`、`callback_delivered_at`、`callback_next_retry_at`、`sync_fallback` 5 列，同步落盘观测值）。原内存锁 `inFlightCallbackDeliveries`、`PERMANENT_CALLBACK_ERROR_RE` 正则判定与 `botScheduler` 60s `onTick` 中的 `retryPendingCallbacks` 均已移除：原子互斥与投递状态由单一深模块 `OneShotDeliveryGate`（`server/delivery-gate.ts`）通过 SQLite `claim*` / `release` / `succeed` 保证（重启不重投）；回调发送与重试由 `CallbackDeliveryChannel`（`server/callback-delivery-channel.ts`）经 `CallbackDeliveryAdapter` seam 注入生产 `createPaseoCallbackDeliveryAdapter` 执行，并内置独立指数退避定时器（按最早 `callback_next_retry_at` 动态调度、上限 5 次、`dispose()` 清理、启动恢复队列）。写路径不再写入 `[permanent]` 前缀（具名常量 `LEGACY_DELEGATION_PERMANENT_ERROR_PREFIX` 位于 `shared/bots.ts:443`，`server/bot-memory.ts`（`:1344`、`:4876`）为内联字面量 SQL `LIKE '[permanent]%'` 只读兼容匹配）；失败必打 `console.warn`、写 `bot.delegation.callback_failed` 审计并释放 `callback_delivered = 0`、`callback_delivered_at = NULL`，结构化 `permanent` 或耗尽后不再重试并对子 Bot 回调触发 `failDeferredParentOnCallbackFailure`。
    - **`agent.turn.after` 与纯函数 `turn-routing`**：`agent.turn.after` 编排已下沉至独立可测模块 `server/agent-turn-after.ts`（`index.server.ts` 仅保留极薄依赖注入 adapter）；身份解析、stale-turn 守卫与子代理判定统一收拢到纯模块 `server/turn-routing.ts`（`resolveManagedThreadContext`、`isTurnStaleForRecord`、`isChildSubagentAgent`，复用在 `server/agent-turn-after.ts`、`server/bot-delegation.ts` 与 `server/bot-runtime.ts`）。`soundAlertHub.emitTurnStopAlert` 的 `isSubagent` 现复用 `isChildSubagentAgent(agent, snapshot.snapLabels)`（保留仅读 `snapshot.snapLabels` 语义）。
    - **`timeline.refetch` 按 `turnId` 扩窗与防误判 `silent`**：`index.server.ts` 中 `agent.turn.before` / `agent.turn.after` 统一调用 `fetchTimelineForTurn`，首次维持 `{ direction: "tail", limit: 1, wholeTurns: true }` 零额外开销，仅在 `turnId` 非空且未命中时依次扩窗 `[20, 50]`；`extractTurnArtifacts` 在显式传入 `turnId` 未命中时返回 `turnMatched: false` 且不再回退至最后一个 `user_message`，`agent.turn.after` 传入 `timelineMissing: true` 使 `classifyTurnStop` 在完成态下返回 `"completed"` 而非误判 `"silent"`。
    - **委派回合归属绑定与运行态拒派（无 Schema 变更）**：`BotDelegationCoordinator` 维护内存表 `pendingDispatchByAgentId`（在 `team_bot_delegate` 与 Plan Gate 调 `dispatchDelegatedTurn` 前登记）和 `turnOwnerByAgentId`（由 `agent.turn.before` 调用 `bindTurnToPendingDelegation` 绑定；无 pending 时若 DB 已有活跃委派则续绑多轮回合，否则标记非委派回合）。`handleBotTurnAfter` 按 `turnId` 校验归属，无 owner 时仅在 `turnStartedAtMs >= Date.parse(del.createdAt)` 下结算；未知 `turnStartedAtMs`（如插件重载后）保留 `shortcut:` 回退。派发前 `inspectLiveAgentBusyState`（复用 `isLiveAgentBusy`）检测到目标 Agent `status === "running"` 或 `waitingOn > 0` 时直接返回 `bot_busy`（`reason: "agent_running"`，`activeDelegationId: null`）且不入队、不落库。

---

## 七、五层 AI 文本优化与进化机制升级

- **五层跨层感知文本优化（`server/bot-text-optimizer.ts`）**：
  - `BotTextOptimizer.optimize()` 为目标 Bot 加载全套五层基线上下文：`SOUL.md`、`AGENTS.md`（不存在时回退 `getDefaultAgentsMarkdown(bot.templateId, locale)`）、继承的共享成员/团队画像、局部 `USER.md`、`MEMORY.md`、本地可用 `knowledge/` 索引（至多 12 条，含 `when_to_use` / `title`）及私有/宿主机 `skills` 索引（各至多 10 条）。
  - `buildOptimizationPrompt()` 按 `fieldKind` 精确裁剪注入切片并显式声明正交防重复约束（例如优化 `bot_soul` 时注入 `AGENTS.md` 防止把作业规程写进 `SOUL.md`；优化 `bot_agents` 时注入 `SOUL.md`、`MEMORY.md`、合并画像、`knowledge/` 索引与 `skills` 索引；优化 `bot_profile` 且 `contextHints.profileTarget === "bot_user_override"` 时注入继承共享画像防止 `USER.md` 重复）。
  - 客户端同步在 `client/bot-inspector-panels.tsx` 传入 `profileTarget`（`shared_team` / `shared_member` / `bot_user_override`）与 `profileId`，并在 `client/bot-editor-modal.tsx` 新增可折叠的「作业规程 (`AGENTS.md`)」编辑与 `bot_agents` 优化区。
- **定期复盘 v4 与旧模板自动刷新（`shared/bots.ts`、`server/bot-runtime.ts`、`server/bot-scheduler.ts`、`index.server.ts`）**：
  - 将默认定期学习模板升级至 `BOT_LEARNING_PROMPT_VERSION = 4`，要求先按七步路由判定顺序与七层一行定义分流，并写入 3 条 `knowledge` 正向触发规则（同周期 >=2 次重复查证稳定事实、`bot_recent_work_digest` 中的稳定环境事实、`memory/daily|topics` 中被 >=2 次引用且 30 天未变的段落升级并在原处留指针），再通过 `bot_propose_evolution` 将完整替换 Markdown 路由至单一受保护层（`soul` / `agents` / `user_override` / `private_skill` / `knowledge`）。
  - `isLegacyDefaultLearningPrompt()` 覆盖未修改的 v1/v2/v3 默认学习模板（自定义 prompt 保持原样），在插件启动、注册表初始化（`botRuntime.refreshLegacyLearningSchedules()`）及调度器定时/手动触发（`resolveUpToDateSchedule()`）时自动刷新且保留 `enabled` / `cronExpr` / `quietHours` / `threadMode` / `name`；工作台「记忆」面板同步提供旧模板提醒与一键「升级进化模板」按钮。
- **一句话建 Bot MVP（`client/bot-editor-modal.tsx`）**：
  - 创建模式在 `SOUL.md` 上方提供一句话描述输入与生成按钮，通过 `Promise.allSettled` 并发调用 `optimizeText`（`bot_soul` 与 `bot_agents`，`currentText: ""`），成功后写入对应草稿、自动展开 `AGENTS.md` 并显示「AI 草稿」徽标；失败项保留原值并弹错误 toast。该入口仅生成草稿，不自动创建，不修改 provider/model、MCP 或 `USER.md`。
- **进化提案全量契约与防噪门禁（`server/bot-tools.ts`、`client/bot-evolution-proposals.tsx`）**：
  - `bot_propose_evolution` 要求 `proposedMarkdown` 为完整替换文本，支持 `user_override` 读写 `<bot>/USER.md` 并硬拒 `scripts/` 与共享 `profiles/`；执行阶段对行尾与空白归一化后拦截空改动（含 `target='agents'` 且文件尚未落盘时与中英文默认模板一致的情况），并对同 `target` / `skillId` / `targetPath` / `proposedMarkdown` 的待审提案返回 `{ ok: true, deduplicated: true }` 避免重复堆积。
  - `BotEvolutionProposalsCard` 对超过 180 字符或 6 行的提案正文提供「展开全文 / 收起」切换，方便人工完整审阅后再采纳或拒绝；`user_override` 提案归属工作台 `Setup` -> `Profile` 子 tab 审批。
- **跨 Bot 学习提案聚合、批量采纳边界与创建开关（`shared/bots.ts`、`shared/bot-contracts.ts`、`server/bot-runtime.ts`、`client/bot-learning-tab.tsx`、`client/bot-evolution-hooks.ts`）**：
  - `team_collab.bots.evolution_list_pending.request` 跨可见 Bot 聚合全部 pending 提案（支持可选 `target` 过滤），服务端现读磁盘 `currentMarkdown`（文件不存在则返回空串，`AGENTS.md` 缺失也不回退默认模板），按 `riskTier` 升序（`knowledge` = `low`、`private_skill` = `medium`、`user_override` / `agents` / `soul` = `high`）与 `createdAt` 降序排列。
  - `team_collab.bots.evolution_batch_accept.request` 在执行任何文件或数据库写入前先完成权限与全量原子预检（归属、pending 状态、路径合法性），任一条 `target !== "knowledge"` 即整批拒绝并报错；`BotLearningTab`（注册为 `team-collab-bot-learning`，多 host 拉取复用 `client/bot-evolution-hooks.ts`）按 Bot 分组并在同组内按风险升序展示，仅 `knowledge` 子组提供「全部同意」且用 `useRef` 锁防止同 tick 双触发，中/高风险提案无批量入口且强制展开 `current` vs `proposed` diff 后才启用单条同意。单条 `evolution_resolve` 语义不变。
  - `TeamCollabBotsCreateInputSchema` 新增可选 `enablePeriodicLearning`（update schema 不加），`createBot` 在生成 `botId` 后复用 `buildDefaultLearningSchedule`（默认不勾选）；`refreshLegacyLearningSchedules` 与 `resolveUpToDateSchedule` 仅在实际改写某 Bot 的旧版默认学习提示词时写 1 条 `bot.schedule.auto_refresh` 审计事件（`actorSource: "system"`，`actorId: "system"`，`summary` 含 `botId` 与 `from -> to` 版本）。

---

## 八、Harness Curator 闭环自优化与可观测工具增强

- **定位与目录资产（`server/bot-templates/harness-curator/`）**：提供面向 Team Bots 的周级 Harness 评测与提案种子模板，包含 `SOUL.md`、`AGENTS.md`、4 个渐进式技能包（`trace-diagnosis`、`harness-propose`、`regression-eval`、`pareto-select`）以及与检查器一一对应的 36 题固定回归集（`skills/regression-eval/references/regression-set.md` 与 `checkers.md`）。自身资产改动走 `bot_propose_evolution` 审批，跨 Bot 优化仅交付证据包与可回滚 diff。周级运行以 `memory/topics/harness-ledger.md` 为汇总账本，并在周期末向 owner 推送摘要通知。
- **工具化采集链路（主链路 + 按需只读 SQLite 补充）**：`AGENTS.md` 第 1 步「采集」与 `trace-diagnosis` 技能统一以内置只读工具为主采集链路；仅在需要读取 `bots/bots.sqlite`（`bot_delegations` / `bot_trigger_runs`）或做跨字段/按 `agent_id` 的精确 SQL 聚合核验时，按需补充 `sqlite3 -readonly`：
  1. `bot_usage_turns(days, limit<=200, minCostUsd?, failedOnly?)`：按时间窗、Bot 归属（`personal` 仅限 `ownerMemberId`）与允许工作区过滤 `turn_events`（项目白名单不可核验时 fail-closed，可用时涵盖至多 200 个允许工作区与自身 `bot:<id>`），按 `cost_usd` 降序返回明细（含 `toolCallCount`、`cachedInputTokens`、`nudgeKind`）及过滤后总数 `total`（不受 `limit` 截断）；
  2. `bot_usage_summary(groupBy="member" | "bot" | "model")`：`groupBy="bot"` 按 `workspace_id` 的 `bot:` 前缀聚合为 `byBot`（非 Bot 工作区归入 `"non-bot"`），日期窗口改用本地日历日期与 `UsageLedger.formatLocalDate` 对齐，项目白名单不可核验时 fail-closed，合并至多 200 个允许工作区与自身 `bot:<id>` 并对累加费用做 `1e8` 舍入；
  3. `bot_audit_recent(limit<=500)`：上限从 50 提升至 500，在 SQL 层直接施加 `personal`（`actor_id` / `target_owner_id`）与项目白名单（`workspace_id` 及自身 `null` 工作区事件）过滤，保证 `events`、`totalCount`、`countsByRisk`、`hasMore` 全部基于真实作用域，`workspaces.list` 不可用时 fail-closed；
  4. `bot_recent_work_digest(maxItems<=500)`：`maxItems` 上限升至 500，`UsageLedger.queryWorkDigest` 解除 `100` 行硬截断并配合 `countWorkDigest` 返回 `counts.turnsInWindow`、`counts.permissionEventsInWindow` 与 `truncated`；`correctionsAndFailures` 上限为 `maxItems`，`recentHighlights` 与 `permissionPatterns` 各最多返回 15 条，源行含 `turn_id` 时携带 `turnId`。
- **调度时区与 `nextRunAt` 语义**：
  - `BotScheduleSchema` 新增可选 IANA 时区字段 `timezone`（`bot_manage_schedule` 与 `createBot`/`updateBot` RPC 的 `assertValidSchedules` 均使用 `Intl.DateTimeFormat` 校验非法时区并报错，`bot_manage_schedule` 支持显式传 `null` 清空回宿主机默认时区，UI 覆盖同 `id` 调度时保留已有 `timezone`）；
  - `shared/bots.ts` 缓存 `Intl.DateTimeFormat` 实例（Map 上限 64）并抽出 `matchesSimpleCronParts(expr, parts)`，`matchesSimpleCron(expr, date)` 保持导出；`BotScheduler.isScheduleDue`、`isWithinQuietHours` 与墙钟分钟去重键 `formatMinuteKey` 均按 `schedule.timezone` 计算（防跨时区静默时段误判与 DST 回拨重叠小时重复触发）；
  - `bot_manage_schedule` 的 `list` 与 `upsert` 返回 `effectiveTimezone`（`schedule.timezone ?? 宿主默认时区`）和带偏移的 ISO 8601 `nextRunAt`（`cron` 按月/日/时/分字段跳步扫描最多 366 天，确保月级 Cron 与 DST 回拨周准确解析，未命中返回 `null`；`interval` 为 `lastTriggerAt + intervalMinutes`，无触发记录返回 `null`）。
- **定时任务原生通知目标与结算（`shared/bots.ts`、`server/bot-memory.ts`、`server/bot-runtime.ts`、`server/bot-scheduler.ts`、`server/bot-tools.ts`、`client/bot-skills-triggers-panels.tsx`）**：
  - **字段与校验**：`BotScheduleSchema` 新增 `notifyMemberIds`（上限 20 人）与 `notifySeverity`（`BotScheduleNotifySeveritySchema`：`"info" | "warning" | "urgent"`，默认 `"info"`）；`assertValidSchedules` 与 `bot_manage_schedule` 复用 `assertValidScheduleNotifyMemberIds` 校验启用成员，`personal` Bot 仅允许 `ownerMemberId`（为空时拒绝非空列表）。既有未变更的 `notifyMemberIds` 不阻断开关/编辑；`bot_manage_schedule` 仅在显式传入并变更非空列表时检查 `notify` 工具组。
  - **先落库再发送与 Schema v7 → v8 → v9**：`BotScheduler.tick()` 与 `triggerManualRun()` 先解析目标线程并写入 `bot_trigger_runs`（`status="queued"`、`settlement_status="queued"`），发送后仅在字段变更时调用 `patchTriggerRunDispatch()`，派发失败调用 `markTriggerRunDispatchFailed()`。PR #41 曾引入 `BOT_MEMORY_SCHEMA_VERSION = 7`，PR #43 增加对账与终态 3 列升至 `v8`，合入 PR #44 任务–线程生命周期联动后升至 `BOT_MEMORY_SCHEMA_VERSION = 9`（幂等 `PRAGMA table_info` 与 `CREATE INDEX IF NOT EXISTS` 支持从 v6、PR #41 v7 或 PR #43 v8 无缝迁移），单表 `bot_trigger_runs` 合并派发列（`delivery`、`fallback_reason`）与结算列（`thread_id`、`thread_title`、`agent_id`、`settlement_status`、`settled_at`、`notified_at`）及两个部分索引（`idx_bot_trigger_runs_active_agent`、`idx_bot_trigger_runs_active_thread`）。`BotTriggerRunDeliverySchema`（`"dedicated" | "primary" | "primary_fallback"`）单一定义于 `shared/bots.ts`，服务端统一走 `parseTriggerRunDelivery`。
  - **关联结算、短路与通知**：`parseLeadingTriggerPromptTag` 严格行首匹配 `[Scheduled: <name>]`（兼容后置 `[FALLBACK · ...]`）以及 `[Manual Run · <name>]` / `[Manual Run]`（手动分支才剥离 `[from @...]`）；空 `promptText` 仅认领同 `threadId` 且 `delivery === "dedicated"` 的行，其余拒认领并记 warn。`BotRuntime` 维护按 24h 窗口懒加载的内存活跃集（`activeRunThreadIds` / `activeRunAgentIds`）短路非定时热路径钩子。仅 `source === "schedule"` 在终态（`completed` / `failed` / `needs_input` / `canceled`；`waiting_permission` 不通知也不写 `notified_at`）经 `claimTriggerRunNotification` 按 `runId` 去重后调用 `BotNotifier.notifyTeammates()`（复用 `BotNotifier.notifyTeammates()` 站内原生通知与声音告警通道，不触发外发 Webhook，按当前启用成员过滤、正文脱敏并按 400 字符预算保留尾部线程引用，不传 `agentId` 以直达工作台线程）；`source === "manual"` 仅落库结算不发通知。`agent.turn.after` 中对 `handleScheduledRunTurnAfter` 异常隔离并记 error，不阻断 hook 链。
- **专属线程 fail-closed 策略（替代原 `primary_fallback` 回落，保留历史只读兼容）**：
  - `schedule`、`event`（默认 `threadMode: "dedicated"`，确定性 `thr_evt_` 线程）及无日程临时 `periodic-learning` 触发在创建专属线程失败或意外返回主线程时直接抛错，严禁回落主线程（`ensureIsolatedNamedThread` 与 `ensureDelegationThread` 亦禁止静默回退 `ensureThreadAgent`，且 `ensureDelegationThread` 强制显式传 `threadMode`）。
  - `BotScheduler` 捕获失败后记录 `failed` triggerRun 并调用 `notifyDedicatedThreadFailure` 向 `ownerMemberId` 发 `warning` 告警；历史 `delivery = "primary_fallback"` 数据保留只读兼容（`BotTriggerRunDeliverySchema` 保留枚举值、`getBotInbox` 与 `bots.deliveryPrimaryFallback` 徽标仍兼容历史记录）。
- **派发统一能力、防自动挂载与 `send` 队列逐回合结算**：`bot_dispatch_agent(action="create")` 调用 `wsRef.agents.create` 时显式传入 `background: false`（防止继承 Bot 后台隐藏属性），支持透传 `labels`、`thinkingOptionId` 与 `systemPrompt`，并自动强制写入真实 `labels["paseo.parent-agent-id"]`（不可被入参覆盖或置空）且在 `endPluginDispatchCreate` 之前同步写入 `bot_dispatches` 防止异步 `agent.create.after` 重复建单；`handleAgentCreateBefore` 与 `handleAgentOpenBefore` 同步识别 `paseo.parent-agent-id`（顶层/`config.labels`/`parentAgentId`/`callerAgentId`）及 `TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY`（未显式携带 `team-collab.attachedBots` 时视为 Bot 派生 Worker），防止误自动挂载 `autoAttachToAgents="all"` 的 Bot。`bot_dispatch_agent(action="send")` 在发消息前先写 `bot_dispatches`（幂等补齐 `turn_id`、`queued_behind_turn_id` 两列，记录前置运行中 `activeTurn.id`；若 `ref.send` 抛错则立即标 `failed` 不留孤儿 `running`），由 `agent.turn.before` 调用 `bindNextActiveDispatchToTurn` 绑定队头，`handleDispatchedAgentTurnAfter` 每次仅结算匹配 `dispatchId` / `turnId` 或 FIFO（`created_at ASC, rowid ASC`）的首条记录，消除连续 `send` 队列首回合塌缩。

---

## 九、Bot Task List 与全局协同拓扑 / 任务推进图（Phase 2 & Phase 3）

- **统一结构化 Task 模型（`shared/bot-tasks.ts`、`server/bot-memory.ts`、`server/bot-task-service.ts`）**：
  - 在 `bots.sqlite` 新增 `bot_tasks`、`bot_task_dependencies`、`bot_task_links`、`bot_task_deliverables`、`bot_task_events` 5 张表，并为 `bot_dispatches`、`bot_delegations`、`bot_trigger_runs` 幂等增补 `task_id` 列；删除 Bot 时将未终结任务软取消保留历史树。
  - `BotTaskService` 在单事务内检验 `parentTaskId` 与 `dependsOn` 环路及树深（上限 6 层）并级联重算子孙节点 `root_task_id`；通过 Paseo `agents.list` 2s 缓存实时读取关联 Agent 执行态，并与业务态分级比对（含 15s 空闲 / 60s 运行防抖）：`isBotTaskLinkFailureRuntimeStatus` 仅将 `failed` / `aborted` / `canceled` 视为失败并标红为 `needs_review`（`execution_failed_or_closed`），干净结束的 `closed` / `archived` 保留为终态并降级为中性 `pending_confirm`（`execution_finished_unconfirmed`），`driftAlertTaskCount` 仅计 `needs_review`，Tab 红点由 `driftAlertTaskCount + waitingPermissionTaskCount > 0` 驱动；`bots.sqlite` `v12`（由 `v11` 升级，保留 `bot_trigger_runs.cooldown_key` 列与 `idx_bot_trigger_runs_cooldown` / `idx_bot_dispatches_running` 索引，新增 `bot_emitted_pr_events(pr_key, canonical_url, workspace_id, agent_id, turn_id, created_at)` 与 `idx_bot_emitted_pr_events_created_at` 索引）支持三项治理：1) 空闲任务对账取消 Bot 级全局忙锁，改为**按目标线程独立判忙**，同 tick 内 `dedicated` 定时任务唤醒的线程放入 `skipThreadIds`（不阻塞同 Bot 其他空闲线程），每 Bot 每 tick 最多提醒 `BOT_TASK_RECONCILE_MAX_THREADS_PER_BOT_PER_TICK`（`3`）个空闲线程（优先 `needs_review`、其次最早 `lastTerminalAt`、再按 `threadId` 排序），并将 `needs_review` 失败态纳入一次性提醒（指纹纳入 `driftState`，`detailJson` 记录 `driftState`，提醒文案区分 `[needs_review: failed/closed]`）；2) `eventCooldownSec` 按事件实体键（`resolveEventCooldownEntityKey`：`turn.pr_created` 优先经 `parseCanonicalPrUrl` 规范化为 `pr:<host>:<owner/repo>#<N>`，无法解析时回退 `normalizeCooldownPrUrl`；其余按 `entityKey` → `ws:` → `agent:` → `member:` → `project:` → `null`，超 200 字符按 `:sha256:` 压缩）通过 `getLastTriggerRunAtForCooldown` 独立去重，不改动 `trigger_id`（防止 Bot Graph 触发器节点分裂）；3) `agent.turn.after` 将 `GitConfigurator.listRemoteUrls` 收集的当前仓 remote 列表传入 `extractTurnArtifacts`，`turn.pr_created` 严格受 `outcomeKind !== "failed"`、`artifacts.createdPrUrl && artifacts.createdPrKey`（仅真实 PR/MR 创建类 CLI / 显式 `POST` API / MCP 工具成功输出且通过占位过滤与 remote 匹配）与 `claimEmittedPrEvent`（90 天过期清理 + `INSERT OR IGNORE` 跨重启幂等）三道门禁保护，与 `resolveEventCooldownEntityKey` 共享同一 `canonicalKey`。
  - 无人值守子 Agent `modeId` 护栏（`unattendedChildModeGuard`，默认 `"coerce"`）在 `agent.create.before` 的 `background` 早退之前与 `bot_dispatch_agent(action="create")` 源头同步生效：严格按因果谱系识别受管 Bot 子 Agent（不读工作区归属元数据，避免误伤人类前台创建），优先读取 `providers.snapshot()` 的原生 `modes[].isUnattended === true`（缺失该字段时再按 `rank >= 2` 兜底，`pi` 等 `modes: []` 绝不注入 `modeId`，`confirm` 仅告警不提权，支持 `allow-interactive-mode` 逃生口）。
  - 任务进入 `done` / `cancelled` 时检测 `executes` / `delegates` 关联且仍活跃的子 Agent（排除 `thread`/`origin`），默认仅告警返回 `lingeringAgents`；显式 `archiveLingeringAgents: true` 时受 `managed_bot_thread`、`shared_with_active_task`、`self_agent`、`policy_denied`（含 `confirm` 及 `allowedProjectKeys` 越界）和 `live_unavailable` 边界保护后执行归档。
  - 会话启动时向受管 Bot 注入精简 `[Active Bot Tasks]`（上限 12 条 / 2048 bytes）；多步任务或调用 `bot_dispatch_agent` / `bot_handoff_workspace` / `team_bot_delegate` / 原生 `create_agent`（`agent.create.before` 透传经 `BotTaskIdSchema` 校验且兼容首尾多余引号的 `labels["team-collab.task-id"]` 到 `metadata`，`agent.create.after` 在缺失 `explicitTaskId` 或 `parentAgentId` 时非阻塞回退读取 `agents.ref(id).current().labels`，严格保留越权校验并在拒绝无权 `explicitTaskId` 后清除残留 `metadata["team-collab.task-id"]`）未传 `taskId` 时优先复用活跃任务：`ensureTaskForDispatch`（收窄为 5 个参数，从 `bot_dispatches` 内部解析 `sourceThreadId`/`targetAgentId`/`workspaceId`/`taskId`）复用同 Agent 同 Bot 活跃任务（手动优先，再按 `updatedAt DESC`），`ensureTaskForDelegation`（收窄为 6 个顶层参数，从 `bot_delegations`/`bot_threads`/`botStore` 内部解析身份与线程属性并经 `botTaskTurnMutatedHook` 回写）与 `ensureTaskForHandoff`（收窄为 5 个顶层参数，`handoff` 内聚子对象）同步保持既有建单/复用语义；`handleNativeCreateAgentAfter` 仅在未传显式 `task-id` 时按 4 级顺序解析活跃父任务（优先级 A：父 Agent 通过 `agent` link / `bot_dispatches` / 运行中 `bot_delegations` 关联的同 Bot 活跃任务；优先级 B：非 `bot:` 工作区的活跃任务，只读复审/子代理派生在多任务下按 `in_progress` 与非 `native_create_agent_hook` 启发式优选；优先级 C：父线程直接关联的活跃任务，`delegation` 或派生子代理支持多任务优选，主线程按工作区链接隔离避免跨区误绑；优先级 D：无活跃父任务时才兜底自动补建，且终态父任务仍按树深决定 `parentTaskId`；显式无效/越权 ID 绝不回落猜绑），自动补建时在线程插入单行紧凑 `BotTaskTimelineCard` 并同步 Inspector `Tasks` 列表。
  - **`waiting` PR deliverable 低频只读状态对账（`server/pr-state-prober.ts`、`server/bot-task-service.ts`、`index.server.ts`）**：`BotScheduler.onTick` 以 30 分钟间隔（启动后 2 分钟暖机延迟 + `waitingPrReconcileInFlight` 互斥锁）调用 `reconcileWaitingPrTasks`，单 tick 最多扫描 50 条 `waiting` 任务、探测 20 个去重 canonical PR（`github` 用 `gh pr view`、`gitea` 用 `gt pr view --no-input`，跳过插件 `shims` 目录，禁交互 env，10s 超时 / 256KB 上限；`gitlab`/异常/注入参数一律 fail-closed 返回 `unknown`）。仅在全部有效 PR 均返回 `merged`（允许忽略历史 `hook:` 占位脏 URL）、无活跃子任务、无活跃执行/待审批权限、且 TOCTOU 二次复查仍为 `waiting` 且未新增未核验 PR 时，置为 `done`、清空 `blockedReason`、写 `pr-reconciler` 系统事件与 `bot.task.pr_merged_auto_done` 审计，并在未归档源线程追加 `status_changed` 卡片（零 LLM 唤醒）。
  - 父任务经 `updateTaskForMember` 或 `updateTaskForBotTool` 从非终态进入 `done` / `cancelled` 时，`cascadeTerminalToAutoCreatedDescendants` 沿 `parentTaskId`（受 `BOT_TASK_MAX_TREE_DEPTH` 与 `visited` 保护）逐层自顶向下校验并剪枝：仅在同 Bot、`autoCreated === true` 且无执行链接或全部执行链接明确为终态（`liveMap === null` 或含 `unknown` 一律 fail-closed 不误关）时级联置为相同终态并派发 `status_changed` 事件，遇跨 Bot、活跃手动或未级联的活跃自动节点立即停止向下穿透。
- **全局协同拓扑图与任务推进图（`shared/bot-graph-model.ts`、`server/bot-graph-service.ts`、`client/bot-graph-screen.tsx`）**：
  - **全局协同拓扑图（`BotTopologyView`）**：固定三层水平布局（`成员与触发器 → Team Bots → 工作区与 Agents`），宽屏经 `client/web.ts` 中严格 `Platform.OS === "web"` 门控的 `GraphEdgeSvgOverlay` 绘制曲线箭头，移动端自动降级为纯 React Native 折叠层级与连接标签。左列触发器仅保留真实 `schedule` / `event` 触发器，排除 `dispatch:*` 一次性回调噪音（不影响 `dispatchByTargetAgent` 与右侧派发链路）；成员节点移除易混淆的 `activeTaskCount`，改为由同源 Tier-1 Bot 节点推导的 `BotGraphMemberLifecycleSummary`（`running` / `awaiting approval` / `needs reply` / `error` / `paused` / `idle`）。中列 Bot 节点融入活跃与可收尾线程摘要 `threadSummaries`（过滤已归档线程，按等待优先与 `waitingSince` 升序排列，卡片上限 5 条，超出以 `extraThreads` + `+N` 折叠并支持在详情抽屉查看全部与一键打开），卡片默认展示线程与待回复计数、支持点击展开子行与点击 `Needs reply` 直达等待线程，展开态由 `computeTopologyCanvasLayout` 动态增加高度且固定连线锚点。`Bot ↔ Bot` 连线完全由真实委派、跨 Bot 任务、事件与交接动态聚合（活跃实线含计数与告警色 + 可通过 `botGraphShowHistory30d` 开关控制的近 30 天历史虚线），不读取静态配置。工作区内已归档/关闭 Agent 自动折叠为 `+N 已归档` 计数徽章。
  - **右侧详情抽屉（`BotGraphDetailDrawer`）**：复用 `InPlacePermissionPanel` 在抽屉内原地审批或拒绝关联 Agent 权限请求，成员详情展示同源 Bot 生命周期摘要标签，Bot 详情列出全部活跃/关联线程并支持一键打开，同时查看 30 天历史协作清单、产出物与关联根任务，并一键跳转线程、工作区或原生 Agent。
  - **任务推进图（`BotTaskFlowView`）**：按 `rootTaskId` 基于 Kahn 算法进行 DAG 分层，支持「Bot 泳道 / DAG 任务树」切换，区分父子拆解、前置依赖（虚线未满足 / 绿色已满足）与跨 Bot 转交，显示任务耗时、阻塞原因与交付物，并与拓扑图高亮子图双向联动。
  - **隐私裁剪**：`BotGraphService` 在请求级按调用成员执行 `canMemberViewBot` 过滤，绝不向无权成员暴露他人私有 Bot 节点、跨 Bot 边或子任务。

---

## 十、任务与人类对话线程双向生命周期联动

- **SQLite v9 迁移与升级说明（`server/bot-memory.ts`）**：
  - `BOT_MEMORY_SCHEMA_VERSION` 升至 `9`（`v7` PR #41 → `v8` PR #43 对账/终态 3 列 → `v9` 合并 PR #44），幂等补齐 PR #41 8 列 + 2 索引、PR #43 3 列并创建部分索引 `idx_bot_threads_human_auto_archive ON bot_threads(bot_id, last_activity_at ASC) WHERE archived_at IS NULL AND is_primary = 0 AND pinned_at IS NULL AND kind = 'human'`；`BotThreadArchivedReasonSchema` 新增 `"tasks_completed"`，不新增 `bot_threads` 冗余时间戳列。
  - **升级提示**：老库中若存在“非主线程、未钉选、关联任务已全部终态且静默超过 24h”的历史 `human` 线程，或“静默超过 24h 且无活跃关联任务”的已结算 `delegation` 线程，升级后的首次定时 Sweep 会分别将其软归档为 `"tasks_completed"` / `"auto_stale"`（保留底层 Paseo Agent，可随时手动恢复或续发消息/委派复活）；若需保留存量，可在设置中将 `botThreadTaskAutoArchiveHours` 调大或设为 `0`。
- **2-SQL 递归闭包与跨 Bot 双轨脱敏（`server/bot-memory.ts`、`server/bot-task-service.ts`）**：
  - `queryThreadTaskClosures` 按 400 ID 分块，每批最多 2 条索引 SQL：先汇总 `bot_tasks.source_thread_id` 与 `bot_task_links(kind='thread')` 直接关联任务，再用 `WITH RECURSIVE` 沿 `parent_task_id` 展开后代（`UNION` 防环，深度上限 `6`）并在内存做单遍 BFS（`visited` 防环、`maxVisited = 2000`）。
  - 零任务线程永不参与自动归档；`totalCount > 0 && activeCount === 0` 时进入 `allTasksTerminal`，仅未归档、非 Primary、未钉选的 `human` 线程进入 `readyToArchive`。
  - **双轨处理**：服务端完成判定与冷却期计算基于闭包内全部真实任务状态，防止不可见子任务仍在跑时误关线程；向客户端返回的 `directTasks` 与 `linkedThreads` 严格按 `canMemberViewBot`（含 `bot_tombstones`）fail-closed 过滤，存在不可见活跃后代时仅显示中性「子任务进行中」提示。
- **两级冷却配置、15 分钟 Sweep 与 6 类安全护栏（`shared/settings.ts`、`shared/bots.ts`、`server/bot-runtime.ts`、`index.server.ts`）**：
  - 宿主机级 `botThreadTaskAutoArchiveHours`（默认 `24`，`0` 关闭，上限 `720`）与 Bot 级 `guardrails.taskAutoArchiveHours`（`null` 继承全局，`0` 单独关闭，`1..720` 覆盖）均保持 `version: 1` 向后兼容，同时作用于任务完结的 `human` 线程（`"tasks_completed"`）与无活跃关联任务的已结算 `delegation` 线程（`"auto_stale"`）；冷却起算点分别为 `max(闭包任务最后终态/更新时间, 线程 lastActivityAt)` 与 `max(delegationSettledAt, 线程 lastActivityAt, 闭包任务最后活动时间)`。
  - 在既有 `BotScheduler.onTick` 中挂载 `sweepTaskCompletedHumanThreads`（15 分钟节流 + `taskCompletedSweepInFlight` 重入锁）；`agents.list` 不可用或抛错时本轮 fail-closed 放弃归档。
  - `getThreadAutoArchiveBlockReason`（`isThreadSafeToAutoArchive` 与 UI 展示复用同一判断源）检查 6 类护栏：`running`、`waiting_on`、`pending_permission`、`requires_attention`、`active_delegation`（入向/出向委派及运行中派发）、`asks_user`。
  - `archiveTaskCompletedThreadsBatch` 在 `BEGIN IMMEDIATE` 事务内重查任务闭包并重验 `cooldownBaseAt` 与截止时间（防 `agents.list` 等待窗口内的 TOCTOU 竞态），再按 CAS 条件更新软归档字段，绝不触碰 `is_primary = 1` 且绝不调用底层 Agent 的硬 `archive()`。
- **反向自动恢复、手动改绑与图谱透传（`server/bot-task-service.ts`、`server/bot-graph-service.ts`）**：
  - 按 `触发事件 × archivedReason` 矩阵执行恢复：用户续发消息与显式绑定/创建/派发活跃任务可恢复 `"tasks_completed"` 与 `"user"`；任务终态重开或新增/改挂活跃后代仅自动恢复 `"tasks_completed"`，不擅自弹回 `"user"` 手动归档线程；后台自动化回调不恢复；`"paseo_archived"` 禁止恢复。
  - `reopenThreadIfSoftArchived` 仅在明确确认底层 Agent 已硬归档/删除时标记 `"paseo_archived"`，遇到 `paseo` 不可用或探测瞬时异常绝不篡改原归档原因；E3/E4 沿 `parentTaskId` 向上恢复祖先线程作为系统级一致性操作执行，不受子任务触发者对祖先 Bot 的权限拦截，但 `emitTaskChange` 与所有查询仍按成员可见性隔离。
  - `reopenSoftArchivedThread` 在 `BEGIN IMMEDIATE` 事务内清空归档字段并保持原有 `is_primary = 0`（不再强补 Primary）。
  - `updateTask` / `bot_task_update` 新增 `sourceThreadId`（支持 `null` 显式解绑），同事务清理旧 `origin` thread 链接；`linkTask(kind="thread")` 对称校验目标线程所在 Bot 访问/写权限并拒绝活跃任务绑定 `"paseo_archived"` 线程。
  - `BotGraphTaskFlowNode` 新增 `sourceThreadId` 与 fail-closed 过滤后的 `linkedThreads`，在任务推进图卡片内展示精简线程标并在详情抽屉支持一键跳回对应线程（不新增独立 Thread 节点）。

---

## 十一、后台运行 Bot（隐藏前台入口）

- **架构边界**：`hidden` 是**前台呈现标识**，不是权限或启用开关。服务端 `listBots`、`getBotInbox`、`getBotTaskSummaryCountsMap`、`BotScheduler`、事件订阅、委派执行、进化提案与任务汇总一律不过滤 `hidden`，仅由客户端前台入口过滤；禁止用 `canMemberViewBot` 实现隐藏。
- **契约与持久化（`shared/bots.ts`、`shared/bot-contracts.ts`、`shared/bot-graph-model.ts`、`shared/settings.ts`、`server/bot-runtime.ts`、`server/bot-store.ts`）**：
  - `BotDefinitionSchema.hidden`：`z.boolean().catch(false).default(false)`；`teamCollabBotsCreateRpc` / `teamCollabBotsUpdateRpc` 增加可选 `hidden`；旧 `bots-registry.json` 缺字段默认解析为 `false`，保持 settings `version: 1`。
  - `createBot` 默认 `hidden: false`；`updateBot` 省略 `hidden` 保留原值；`isPrimaryPersonalBot === true` 时在 `createBot`、`updateBot`、`ensurePrimaryBot` 及 `BotStore` 持久化层统一强制 `hidden: false`。
  - `BotGraphTopologyBotNodeSchema.hidden` 默认 `false`；`BotWorkbenchUiPreferencesSchema.showHiddenBots` 默认 `false`（设备级持久化）。
- **单一真源与后台透出（`shared/bots.ts`、`server/bot-delegation.ts`、`server/bot-graph-service.ts`）**：
  - `isBotFrontstageVisible(summary)` 与 `partitionBotsByVisibility(summaries)` 统一定义在 `shared/bots.ts` 并由客户端前台入口复用。
  - `team_bot_list`（位于 `server/bot-delegation.ts`）不过滤 `hidden`，在 `structuredContent` 中透出 `hidden` 字段，并在文本行中对后台 Bot 附带 `hidden=true`，保证主 Agent 仍可发现与委派给后台 Bot。
- **前台入口与管理恢复路径（`client/`、`index.client.tsx`）**：
  - `BotDock` 默认隐藏后台 Bot，但 `alertSummary`、`delegatedRunningTotal` 与 `resolvePrimaryPersonalBotSelection` 仍基于全量 `summaries`。菜单提供持久化开关「显示隐藏 Bot / 隐藏后台 Bot」，开启后归入列表尾部可折叠「后台 Bot」分组（muted 样式 + 「后台」badge，可正常打开 Workbench）。
  - `AgentBotComposerItem` 与 `/bot` slash 过滤后台 Bot；`team-collab-open-bots` 优先打开首个非隐藏 Bot，全部隐藏时回退首个 Bot；`AgentBotsPanel` 不过滤（避免中途隐藏导致已挂载上下文丢失）。
  - `BotEditorModal` 提供「后台运行（隐藏）」开关（主 Bot 禁用并提示不可隐藏）；`BotWorkbenchScreen` 顶部展示「后台 Bot」横幅及「在前台显示」按钮（仅 `canEdit` 可见）；`BotTopologyView`、`BotGraphDetailDrawer` 与 `BotInboxSheet` 保留后台 Bot 并显示「后台」badge。

---

## 十二、Hub 宿主身份与控制面边界（Phase 0 对齐，2026-12-21）

### 12.1 三项拍板决策

1. **控制面归属**：Hub 作为 Bot 模板层（`SOUL` / `AGENTS` / skill 挂载 / `knowledge loadout` / memory 策略）注册中心；Team Collab 做本地实例 + 三方合并；运行时 / 护栏 / 隐私记忆留在本地。
2. **回流与画像边界**：仅回流 `private_skill` + 脱敏 `knowledge` + 打包的 Bot 模板（人工审批走 PR）；`MEMORY.md` / `USER.md` / `profiles` / 运行配置不自动回流；`profiles/members/<id>.md` 归属本地，Hub 仅可选下发团队级（`profiles/teams/<slug>.md`）。
3. **宿主身份**：方案 B（`cdah_env_*` Env Credential），不装 `codevai-hub` 插件、不复用 bridge `gatewayApiKey`；叠加身份拆分 ②：`cdah_env_*` 作纯机器凭据（只校验 hash + 未归档），调用显式带 `memberId`，团队 Bot 取 `triggeredBy`、回落 `ownerMemberId`；Hub 侧按 env owner 或 `shared_group_id` 组成员校验 `memberId`，不匹配即拒绝（H1 场景另走审批）；H1 / H3b 统一挂 `/api/agent-hub/env-daemon/team-bots/` 前缀，不改 `app.ts` 全局 JWT 白名单。

### 12.2 Phase 1 范围与 Hub 依赖矩阵

| 能力项                                                         | Hub 依赖                                                                     | 当前状态                                                                                                                               |
| :------------------------------------------------------------- | :--------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------- |
| 惰性读取 `~/.cdah/env-credential.json` / `CDAH_ENV_CREDENTIAL` | 无 Hub 依赖                                                                  | 已完成（`server/hub-credentials.ts`，缺省即 Standalone）                                                                               |
| `BotHubBindingSchema`                                          | 无 Hub 依赖                                                                  | 已完成（`shared/bots.ts`，可选字段、无密钥元数据）                                                                                     |
| `sync_baseline` 摘要 diff                                      | H3a `GET /api/agent-hub/env-daemon/team-bots/baseline`                       | 客户端与 4 个工具已完成；Hub 分支已实现，未合入 / 未部署                                                                               |
| `sync_baseline` 蓝图正文三方合并                               | H3a-detail `GET /api/agent-hub/env-daemon/team-bots/blueprints/:blueprintId` | Phase 1.5 后端 / RPC / Tools 已完成（`server/hub-blueprint-sync.ts`、`shared/hub-three-way-merge.ts`）；Phase 1.5b Workbench UI 已完成 |
| `promote_skill`                                                | H3b `POST /api/agent-hub/env-daemon/team-bots/skills/promote`                | Phase 1.5 后端 / RPC / Tools 已完成（`shared/hub-skill-preflight.ts`、`server/hub-skill-promoter.ts`）；Phase 1.5b Workbench UI 已完成 |

### 12.3 Backlog（不阻塞 Phase 1/2）

- `cdah_env_*` rotate / 过期能力（现状：无独立 rotate、无过期字段，archive 即吊销）。
- Hub `baseline` 去 `403 ENV_OWNER_REQUIRED` 的 owner 强依赖（改机器视图：全局资产 + `shared_group_id` 组共享）。
- Hub 侧规格见 `codevai-hub` 仓库 `openspec/changes/team-bots-ephemeral-lease/`。

### 12.4 Phase 1 本地实现（仅元数据与摘要比对）

- **模块边界**：
  - `server/hub-credentials.ts`：无缓存、无模块级副作用惰性读取 `CDAH_ENV_CREDENTIAL`（优先）或 `~/.cdah/env-credential.json`，支持 `CDAH_HUB_URL` 覆盖；校验 `cdah_env_` 前缀、正整数 `envId`（兼容纯数字字符串）、1–64 字符 `envSlug` 与无 userinfo/query/hash 的 `http`/`https` `hubUrl`。注：`invalid_json` 错误枚举亦涵盖非 `ENOENT`/`ENOTDIR` 的文件不可读错误（如 `EACCES`/`EISDIR`）。凭据仅留在函数局部变量中，不落盘到 Bot 配置、不进日志/审计/RPC 返回值。
  - `shared/bots.ts`：`BotDefinitionSchema` 新增可选字段 `hubBinding`（`BotHubBindingSchema.optional().catch(undefined)`，旧配置缺字段原样解析，损坏的 `hubBinding` 降级为 `undefined` 而不会丢失整个 Bot）；`BotHubBindingSchema` 仅保存 `hubUrl`、`envId`、`envSlug`、`blueprintId`、`state`（`attached` / `detached`）、`lastSyncedDigest`、`lastSeenDigest`、`lastSeenAt`，自动剥离未知键。
  - `server/hub-baseline-client.ts`：请求 `GET {hubUrl}/api/agent-hub/env-daemon/team-bots/baseline?memberId=...`（`Authorization: Bearer <envCredential>`、`redirect: "error"`、默认超时 10s，兼容 numeric `id` 与 `slug` 匹配），异常返回可区分结果对象且不携带请求头。**注**：客户端已按前向兼容契约携带 `?memberId=`，但 Hub 当前实现尚未读取该参数（仍按 `env.owner_user_id` 裁剪，按成员/组过滤属 Backlog）。
- **4 个 Bot 工具（`server/bot-tools.ts`）**：均通过闭包绑定到当前 Bot（无 `botId` 入参）；`writePolicy: "confirm"` 时 `bot_hub_attach` / `bot_hub_detach` 需 `confirmed=true`，`bot_sync_baseline` 刻意不设 `confirmed` 门禁（仅只读拉取摘要并写 `lastSeen*` 元数据）。

| 工具名              | 入参                          | 网络请求 | 行为与结果枚举                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| :------------------ | :---------------------------- | :------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bot_hub_status`    | `{}`                          | 否       | 返回 `{ mode: "standalone" \| "attached" \| "detached", reason?: "no_credentials" \| "invalid_credentials" \| "no_binding" \| "binding_mismatch", hub, binding }`（`hub` 不含 `envCredential`）                                                                                                                                                                                                                                                                                                 |
| `bot_hub_attach`    | `{ blueprintId, confirmed? }` | 否       | 需有效本地凭据；通过 `patchBot` 写入 `hubBinding`（`state: "attached"`，三个摘要字段置 `null`）                                                                                                                                                                                                                                                                                                                                                                                                 |
| `bot_hub_detach`    | `{ confirmed? }`              | 否       | 将 `state` 置为 `"detached"`，幂等返回，不改动任何本地模板/记忆文件                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `bot_sync_baseline` | `{ memberId? }`               | 是       | 无 `confirmed` 门禁；`memberId` 显式参数优先、省略时回落 `bot.ownerMemberId`（前向透传，Hub 当前未读取该参数）；返回 `standalone`（5 类 reason）、`hub_unreachable`（`network`/`timeout`）、`invalid_response`、`unauthorized`、`env_owner_required`、`forbidden`、`hub_not_deployed`、`http_error` 或 `ok`（`in_sync` / `update_available` / `never_synced` / `blueprint_missing`）。命中蓝图时仅返回 `{ id, slug, name, contentSha256, updatedAt }` 并仅更新 `lastSeenDigest` 与 `lastSeenAt` |

- **Standalone 回落语义**：无凭据（`no_credentials`）、凭据格式/URL 非法或文件不可读（`invalid_credentials`）、未绑定（`no_binding`）、已脱离（`detached`）或当前凭据 `(hubUrl, envId, envSlug)` 与本地绑定不一致（`binding_mismatch`，不自动重绑）时均返回 `standalone`，不发网络请求。
- **本轮不做**：UI、三方合并、蓝图正文拉取（H3a-detail）、自动覆盖本地 `SOUL.md`/`AGENTS.md`/skills/knowledge/memory、`promote_skill`、定时同步、凭据 rotate。

### 12.5 Phase 1.5 实现（H3a-detail 三方合并与 H3b PR-only 技能回流）

- **摘要分离与本地快照**：`BotHubBindingSchema` 新增 `lastSyncedDetailDigest`（存 H3a-detail `content_sha256`，用于 `If-None-Match` ETag 与 `expectedDetailDigest` 乐观锁）与 `lastSyncedAt`；`lastSyncedDigest` 保持存 `blueprint_content_sha256` 对齐 Phase 1 `baseline`。`<botDir>/hub-baseline-snapshot.json` 由 `BotStore` 以 `0o600` 原子写入并拒绝 symlink/非法 JSON，不存凭据或私有层内容。
- **下行三方合并（`shared/hub-three-way-merge.ts`、`server/hub-blueprint-sync.ts`）**：纯 JS/TS LCS diff3（`\r\n` 统一、首次同步非空本地报显式冲突、行对超 `2_000_000` 退化整文件冲突、`hasUnresolvedConflictMarkers` 忽略 Setext `=======`）。`previewBlueprintForBot` 严格只读（仅在存在匹配快照且 `!forceRefresh` 时发 `If-None-Match`）；`applyBlueprintForBot` 校验 `expectedDetailDigest`、拒写未解决冲突、落盘前二次校验 `hubBinding` 防并发 detach/rebind、仅写变化的 `SOUL.md`/`AGENTS.md` 并记 `bot.hub.blueprint_apply` 审计。`USER.md`、`MEMORY.md`、`memory/`、`profiles/`、`writePolicy`、`allowedProjectKeys`、`guardrails` 永不被改动。
- **上行脱敏预检与 PR 回流（`shared/hub-skill-preflight.ts`、`server/hub-skill-promoter.ts`）**：纯 JS/TS `preflightSkillBundle` 对齐 Hub `team-bots-skill-gate.ts`（数量/体积/深度/白名单/禁止私有路径/二进制与 UTF-8/秘密/PII/内网域名与 IP/`scripts/` 确认与 6 类高危模式），零原文回显。`promoteSkillForBot` 仅接受已采纳的 `private_skill`/`knowledge` 提案或本地 `skillId`，防 symlink，**先预检再读凭据与发 HTTP**，请求体严格匹配 Hub `.strict()`（只用 `memberId`，仅在传 `sourceId` 时带 `publish_mode: "pull_request"`，禁止 `direct_push`），对 `422` 诊断与 `200/202` 提示过滤凭据，记 `bot.hub.skill_promote` 元数据审计，不挂载任何自动调度或自动采纳路径。
- **3 个 RPC 与 3 个 Bot 工具**：
  - `team_collab.bots.hub_blueprint_preview.request`（`assertCanView`）、`team_collab.bots.hub_blueprint_apply.request`（先 `assertCanEdit` 再网络/写盘）、`team_collab.bots.hub_promote_skill.request`（先 `assertCanEdit` 再读盘/预检/网络）。
  - `bot_hub_diff_blueprint`（只读免确认）、`bot_hub_apply_blueprint`（**无论 `writePolicy` 为何值均强要求 `confirmed: true` + `expectedDetailDigest`**）、`bot_hub_promote_skill`（**无论 `writePolicy` 为何值均强要求 `confirmed: true`**，无 `direct_push` 参数）。`memberId` 优先取显式参数，其次 `triggeredByMemberId`（团队 Bot 取触发线程 `createdByMemberId`），最后回落 `bot.ownerMemberId`。
- **Phase 1.5b 实现（Workbench UI 与 `hub_detach` RPC）**：
  - `shared/bot-contracts.ts`、`server/bot-runtime.ts`、`index.server.ts`：新增 `team_collab.bots.hub_detach.request` RPC（`confirmed: z.literal(true)`，先 `assertCanEdit` 再 `patchBot`，幂等且不改动本地文件，记脱敏 `bot.hub.detach` 审计），并为 `apply` / `promote` RPC 入参补齐可选 `confirmed: z.literal(true).optional()`（向后兼容旧调用，schema 层拒绝 `false`）。
  - `client/bot-hub-blueprint-panel.tsx`（集成在「设定」Tab 顶部）：展示 `Standalone` / `Detached` / `Attached` 状态、短摘要与更新提示（不展示任何凭据或 URL userinfo），支持只读「预览差异」、`304` 强制刷新、显式冲突警告与手动编辑解决（`hasUnresolvedConflictMarkers` 校验）、两步确认「应用合并」与 `stale_preview` 重试，以及独立「脱离 Hub」二次确认弹窗。
  - `client/bot-hub-promote-modal.tsx`、`client/bot-evolution-proposals.tsx`、`client/bot-skills-triggers-panels.tsx`、`client/bot-knowledge-panel.tsx`：纯函数 `isEvolutionProposalPromotableToHub` 仅允许已采纳的 `private_skill` 与合法 `.md` `knowledge`（排除 `pending`/`rejected`/`soul`/`agents`/`user_override`/`MEMORY.md`/`USER.md`/`memory/`/`profiles/`）展示「推回 Hub PR」；弹窗对 `scripts/` 执行主动与被动显式勾选门禁，提交携带 `confirmed: true` 与 `idempotencyKey`，并区分展示可点击 Git PR URL（校验 `https?://`）、`staged_hub_local` 与脱敏 `422` / `409` / `blocked_local` 诊断。

### 12.6 Phase 2B 实现（纯内存态 `HubLeaseBroker` 与 `agent.open.before` 注入）

- **模块边界（`server/hub-lease-broker.ts`）**：纯内存实现（不导入 `node:fs`，不写 `secrets.json`、`bots-registry.json`、SQLite、临时文件或日志），对接 CoDevAI-Hub Task B（`8e5190c7`）三个 env-daemon 接口：`POST .../ephemeral-keys`（`5_000ms` 超时、`Idempotency-Key <= 128`、`ttl_sec` `1..3600`、`max_cost_usd` `> 0 && <= 1000`）、`GET .../ephemeral-keys/:approvalId?wait=0..25`（`30_000ms` 超时）、`DELETE .../ephemeral-keys/:leaseId`（best-effort 吊销）。所有请求携带 `Authorization: Bearer <cdah_env_*>` 与 `redirect: "error"`。
- **隔离、续期与非阻塞审批**：缓存键按 `${normalizedHubUrl}|${envId}|${botId}|${memberId}|${sortedScopes.join(",")}` 严格隔离 Bot × Member × Scope × Hub × Env；禁止申请 `"hub_control"`（立即返回 `FORBIDDEN_SCOPE`）；校验 `hubBinding.hubUrl === creds.hubUrl`（`HUB_URL_MISMATCH`）与 `envId` 一致性（`HUB_ENV_MISMATCH`）防止凭据外发。并发相同请求共享 single-flight `POST`；剩余 TTL `<= Math.min(60_000, Math.floor(totalTtlMs * 0.2))` 时提前重领并 best-effort 吊销旧 Lease。收到 `202 approval_pending` 立即返回并启动受限后台轮询（结算为 `issued` 后写入 `activeLeases` 供下回合自动生效）。`getStatusSummary()` 仅返回非秘密状态摘要（零 `token` / `ephemeral_token` / `envCredential`）。
- **`agent.open.before` 接入与降级**：对 `purpose === "history"`、`internal === true`、未绑定/已脱离或无目标 scope 的请求直接跳过（零凭据读取、零网络）。`knowledge` 由 `knowledgePolicy.mode`（`hub`/`hybrid`）或同源 knowledge MCP 触发；`memory` 需 `memoryPolicy.mode`（`mcp`/`hybrid`）且存在同源 memory MCP。活跃态仅克隆并向与绑定 `hubUrl` 同源的 HTTP/SSE MCP 服务器注入 `Authorization: Bearer <token>`（不修改原对象，不注入第三方或 `stdio` MCP，不写入 `appendSystemPrompt` / `env`）。降级态（`standalone`、`cluster_mode_required`、`pending_approval`、`denied`、`expired`、`offline`、`error`）不抛错不阻塞本地能力，仅在允许提示词时追加一行脱敏 `[Hub Lease Status]` 说明。`detachHubBinding`、`deleteBot` 触发 `revokeBotLeases`，插件卸载触发 `dispose()`。

---

## 十三、线程一等本体、统一派出账本、三段式进展与多根推进图（Step 4a / 4a.1 / 4b）

- **统一派出主账本与 SQLite `v13` 迁移（`server/bot-memory.ts`、`shared/bot-tasks.ts`、`shared/bots.ts`）**：
  - `BOT_MEMORY_SCHEMA_VERSION` 推进至 `13`，通过 `PRAGMA table_info` + `ALTER TABLE` 幂等追加 `bot_delegations.caller_thread_id` 与 `bot_delegations.caller_task_id`，并创建 5 个查询索引（`idx_bot_tasks_requester_status`、`idx_bot_task_links_relation_target_bot`、`idx_bot_delegations_task_created`、`idx_bot_delegations_caller_task`、`idx_bot_delegations_caller_bot_orphan`）。
  - 启动一次性幂等回填覆盖两类存量孤儿委派：**Class O2**（`task_id` 指向无父任务）仅在存在唯一活跃候选时自动挂载并级联 `root_task_id`，0 候选且仍活跃时补建 `delegation_caller_backfill`；歧义 O2 与 **Class O1**（`task_id IS NULL`）禁止猜测，保持原状归入「未挂载的历史委派」分组（Class O2 提供手动挂载根任务操作）。
  - 复用既有的 `callbackAttempts`、`callbackLastError`、`lastNotifiedTaskStatus` 与实时 `bot_busy` 守卫，不新建 attempt / 进展 / 完成项表。
- **4 步确定性消歧、去重重开与深度上限防环（`server/bot-delegation.ts`、`server/bot-task-service.ts`）**：
  - `resolveManagedCallerContext` 优先采用 `turnOwnerByAgentId` 归属返回 `callerThreadId`，并按 `显式 parentTaskId/taskId → 30m TTL 回合变更映射 activeTurnMutatedTaskIdsByAgent → 线程唯一活跃任务 → 自动补建 delegation_caller_backfill` 解析调用方父任务 `P`；候选集严格限定 `owner_bot_id = callerBot.id` 防止泄露他 Bot 任务 ID。
  - 目标侧去重（60s 内同键复用）与终态重开（写入 `status_changed` `{ reopen: true, delegationId }` 并触发 `reopenTasksCompletedThreadsForTaskTree`）严格放在实时 `bot_busy` 守卫放行之后。
  - `MAX_BOT_DELEGATION_DEPTH = 2` 防环加固覆盖已结案委派线程追问窗口（回查线程最新 `bot_delegations` 行继承 `depth` 与 `delegationChain`）以及 `validateDelegationTaskRefs` 沿 `parentTaskId` 的跨 Bot 祖先链检查。
- **`bot_task_list` 线程级默认收口（Batch 3c / Step 4a.1）**：
  - `scope` 扩展为 `"thread" | "mine" | "related"`（移除 `.default("mine")`），线程上下文内省略时默认解析为 `"thread"`，无线程时回退 `"mine"`，并 fail-fast 拒绝非法组合。
  - `BotMemoryStore.listThreadScopedTasks` 采用两阶段递归 CTE（`UNION` 防环、深度上限 `6`、`MAX_VISITED = 2000`），团队 Bot 按 `canBotViewTask ∩ isTaskVisibleToMember` 与线程/Bot 视角交集 fail-closed 脱敏。
- **三段式任务进展模型（`shared/bot-tasks.ts`、`server/bot-task-service.ts`、`server/bot-graph-service.ts`）**：
  - `acceptance_criteria_json` 同列演进为 `{ id, text, done, doneAt, doneBy }` 对象数组并 union 兼容旧 `string[]`（提示词通过 `formatAcceptanceCriteriaForPrompt()` 渲染）；`BotTaskEventKindSchema` 与 `BotTaskTimelineCardActionSchema` 新增 `"progress_note"`。
  - 零 IO 纯函数 `computeTaskProgress` 仅沿 `parent_task_id` 实时派生双泳道 `subtree`（Task 节点计 1 次、`cancelled` 排除出分母、`blockedReasons` fail-closed 脱敏、500 节点上限 `truncated: true`）与 `execution`（按 link kind 分桶统计运行态与失败数），永不物化计数列或合成单一百分比；`completedItems` 在读取期合并 `bot_task_deliverables`、已完成 `bot_delegations` 与去重 `openspec_ref` 并派生 `isPriorAttempt`（重开前条目标记「上次交付」）。
  - `BotTaskDriftReasonSchema` 新增 `"subtree_finished_unconfirmed"`：作为独立于直接 `execLinkSummaries` 的并列分支推导中性 `pending_confirm`，不自动改写父任务为 `done`（全取消不触发）。
- **三层 Task List、4 段线程一等拓扑与多根推进图（Step 4b / Batch 4–6）**：
  - **三层 Task List UI**：`Received / Outbound` 主轴切换（`listTasksForMember` 支持 `direction: "received" | "outbound" | "all"`、`receivedActive`/`outboundActive` 与 `legacyUnlinkedDelegations`），`deriveBotTaskExecutorKind` 按 `member > bot > agent > self` 优先级派生主执行体并透出复合 `executorKinds`；详情区固定三段分区并渲染 `bot_delegations` 明细与重开历史。
  - **4 段线程一等拓扑（`BotTopologyView`）**：`BotGraphTopologyPayload` 新增一等 `threads`、`tasks` 与 `handoffTargets` 节点，将协作边拆分为 9 种语义边（`member_thread`、`trigger_thread`、`thread_task`、`delegation`、`cross_bot_task`、`task_event`、`agent_dispatch`、`workspace_link`、`handoff`）与正交 `layer: "active" | "history_30d"`；工具栏提供 7 项链路过滤 chips，`botGraphShowHistory30d` 默认 `false` 并显示可点击隐藏历史提示；超过阈值（`3 线程/Bot、24 线程、3 任务/线程、40 任务、120 边`）自动折叠为 Bot 聚合视图；聚焦根 chip 复用 `BotGraphRootTaskChoice.progress` 统一口径。
  - **多根任务推进图默认视图（`BotTaskFlowView`）**：`BotGraphScreen` 默认打开 `task_flow`（保留 `tab=topology` 覆写），`teamCollabBotsTaskFlowRpc` 支持 `rootTaskIds`（1..6 根，默认自动选 `<= 3` 个活跃根，按宿主机持久化于 `botGraphLastRootTaskIdsByHost`，180 节点上限），按根分块垂直堆叠并绘制跨根 `depends_on` 边；卡片高度已调整为 `188px`（宽度 `272px`）并对标题启用 `flexShrink: 0` 防止高密度徽标卡片压缩标题，推进图内不渲染独立 Thread 节点。
