[English](./README.md) | [简体中文](./README.zh-CN.md)

<p align="center">
  <img src="assets/logo.svg" width="120" height="120" alt="Team Collab & Bots logo">
</p>

<h1 align="center">Team Collab &amp; Bots</h1>

<p align="center">
  <strong>让人类研发成员与自主 Team Bots 在 <a href="https://paseo.sh">Paseo</a> 多节点上并肩协作——涵盖 5-Tab Bot 工作台、多 Bot 委派编排、Git Worktree 凭据隔离、交接流转看板与联邦用量台账。</strong>
</p>

<p align="center">
  <a href="https://github.com/CoDevAI-cc/paseo-team-collab/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/CoDevAI-cc/paseo-team-collab/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Paseo 0.17.3 or later" src="https://img.shields.io/badge/Paseo-0.17.3%2B-8b5cf6">
  <img alt="Node 22.13 or later" src="https://img.shields.io/badge/Node-22.13%2B-339933">
  <img alt="Desktop, web and mobile" src="https://img.shields.io/badge/runs%20on-desktop%20%C2%B7%20web%20%C2%B7%20mobile-0ea5e9">
  <img alt="Version 0.1.1" src="https://img.shields.io/badge/version-0.7.0-10b981">
  <img alt="Apache-2.0 License" src="https://img.shields.io/badge/license-Apache--2.0-blue">
</p>

**Team Collab & Bots**（插件 ID 保持 `team-collab`）面向单机或多节点共享 Paseo 守护进程的团队，让**人类研发成员与长期驻留的自主 Bots** 在同一工作台协同作战。你可以按职责拉起带独立 `SOUL.md`、分层 FTS5/Mem0 记忆、技能包、MCP、定时/事件触发与多 Bot 委派（`@cto`、`@ops`）的 **Team Bots**，同时配套成员级 Git Worktree 凭据隔离、未认领提交拦截、跨节点实时分诊、多团队交接看板、跨主机 Git 搬运与 SQLite 用量审计台账。

## 界面预览

> **在线交互式预览（免安装）：** [打开 Acme Corp 虚构演示沙盒](https://codevai-cc.github.io/paseo-team-collab/)（全脱敏虚构数据）。

<p align="center">
  <img src="assets/screenshots/bots-workbench.png" width="760" alt="Team Collab & Bots 工作台，展示结构化任务清单、多 Bot 委派协同与 Capabilities 面板">
</p>

<p align="center">
  <img src="assets/screenshots/bot-create-one-line.png" width="560" alt="一句话建 Bot 弹窗，并发生成 SOUL.md 与 AGENTS.md 并标注 AI 草稿徽标">
</p>

<p align="center">
  <img src="assets/screenshots/bot-learning-tab.png" width="760" alt="顶级学习提案 Tab，展示按 Bot 分组、风险分级、可展开 diff 审阅与仅限 knowledge 的批量采纳">
</p>

<p align="center">
  <img src="assets/screenshots/bots-schedule-triggers.png" width="760" alt="定时任务通知成员、通知级别配置与最近触发记录中的回落主线程徽标示意">
</p>

<p align="center">
  <img src="assets/screenshots/bot-graph-topology.png" width="380" alt="三层 Bot 全局协同拓扑图，展示真实触发器、成员生命周期摘要、Bot 线程摘要、动态双层协作边与 +N 已归档折叠">
  &nbsp;
  <img src="assets/screenshots/bot-graph-flow.png" width="380" alt="根任务横向推进 DAG，展示 Bot 泳道、依赖阻塞状态与交付物">
</p>

<p align="center">
  <img src="assets/screenshots/sidebar.png" width="320" alt="Team Collab & Bots 侧边栏视图，包含顶部 BotDock、按成员与团队池分组的工作区列表、日用量与 Worktree 隔离守卫">
  &nbsp;
  <img src="assets/screenshots/handoff-panel.png" width="540" alt="工作区交接面板，展示多跳交接历史与文件锚定批注">
</p>

<p align="center">
  <img src="assets/screenshots/flow-board.png" width="760" alt="多团队流转看板，按交接阶段与 Agent 角色轨聚合多节点工作区">
</p>

<p align="center">
  <img src="assets/screenshots/triage.png" width="760" alt="跨节点实时分诊队列与原地续推、交接简报视图">
</p>

<p align="center">
  <img src="assets/screenshots/usage-ledger.png" width="380" alt="跨节点 SQLite 用量台账与日预算阈值告警">
  &nbsp;
  <img src="assets/screenshots/audit-log.png" width="380" alt="安全与权限治理审计日志">
</p>

## 核心能力

1. **自主 Team Bots、结构化任务清单与协作拓扑图（`BotDock`、`ThreadPicker`、`InboxSheet` 与 `team-collab-bot-graph`）**：跨宿主机托管个人与团队共享 Bot，每个 Bot 拥有独立 `SOUL.md`、`AGENTS.md`、继承成员/团队画像与局部 `USER.md`、只读 `knowledge/`、FTS5 + Mem0 分层记忆、宿主机/私有 `SKILL.md` 技能包、MCP 绑定、支持 IANA 时区的定时与事件触发器（`bot_manage_schedule` 支持 `timezone`、`effectiveTimezone` 与带偏移 `nextRunAt`，支持 `notifyMemberIds` / `notifySeverity` 在 `source: "schedule"` 运行终态结算后复用 `BotNotifier.notifyTeammates()` 站内原生通知与声音告警自动通知（不触发外发 Webhook），以及专属线程创建失败回落主线程时写入 `delivery: "primary_fallback"` / `fallbackReason`、向所有者发送告警并在 Recent Runs/`InboxSheet` 显示徽标；见[定时触发视图](assets/screenshots/bots-schedule-triggers.png)）、外发 Webhook 及预算熔断护栏。基于 `bots.sqlite` 统一管理结构化任务（工作台默认 `Tasks` Tab、`bot_task_*` 工具、多步与 `bot_dispatch_agent`/`bot_handoff_workspace`/`team_bot_delegate`/`agent.create.after` 自动补建、精简 `[Active Bot Tasks]` 上下文注入、线程紧凑 `BotTaskTimelineCard`、分级待验收告警（失败与阻塞权限亮红 `needs_review`，干净结束降级为中性 `pending_confirm`）、10 分钟空闲跨重启幂等自动催办对账、优先读取原生 `isUnattended` 的无人值守子 Agent `modeId` 护栏，以及终态残留子 Agent 检测与安全归档保护）；通过 **全局协同拓扑图**（三层画布，左列排除一次性 `dispatch:*` 回调噪音仅保留真实触发器，成员卡统一展示 Bot 生命周期摘要，Bot 卡片集成线程与待回复摘要、支持点击展开最多 5 条子行、直达等待线程及 `+N 更多` 跳抽屉查看全部活跃线程，纯动态活跃实线与可开关的近 30 天历史虚线、`+N 已归档` 折叠与抽屉内 `InPlacePermissionPanel` 原地审批）与 **任务推进图**（Kahn 分层 Bot 泳道/任务树，卡片显示精简线程标并在详情抽屉一键跳回，与拓扑高亮双向联动）可视化全链路协作。支持任务与 `human` 线程双向生命周期联动（全后代子任务树完成判定，主线程/钉选/零任务线程豁免，可收尾倒计时条与「立即归档」「钉选保留」按钮，默认 24h 两级可调冷却与 6 类安全护栏，可恢复 `"tasks_completed"` 软归档与反向自动恢复，以及任务手动关联/改绑/解绑线程）。内置五层跨层感知 AI 文本优化（`AgentTextAssist`）；新建 Bot 时支持一句话并发生成 `SOUL.md` 与 `AGENTS.md` 草稿并标注「AI 草稿」徽标，审阅后再手动创建（见[一句话建 Bot 视图](assets/screenshots/bot-create-one-line.png)），并提供默认未勾选的定时复盘学习开关（工作日 23:00）。支持 v4 定期复盘与 5 目标人工审批进化提案（`soul` / `agents` / `user_override` / `private_skill` / `knowledge`，含旧模板自动/一键升级并记录 `bot.schedule.auto_refresh` 审计与去重），以及跨 Bot 聚合的顶级「学习提案」Tab（`team-collab-bot-learning`，支持风险分级、展开 diff 审阅与仅限 `knowledge` 的预检后批量采纳；见[学习提案视图](assets/screenshots/bot-learning-tab.png)）。内置 `harness-curator` 种子模板（`server/bot-templates/harness-curator/`，含 `trace-diagnosis`、`harness-propose`、`regression-eval` 36 题回归集与 checkers、`pareto-select`）及可观测工具（`bot_usage_turns`、`bot_usage_summary` `groupBy="bot"`、上限 500 的 `bot_audit_recent` / 解除截断并带 `turnId` 的 `bot_recent_work_digest`，以及 `bot_dispatch_agent` 创建强制前台 `background: false` 并透传 `labels`/`thinkingOptionId`/`systemPrompt`、自动写入 `paseo.parent-agent-id` 防自动挂载 Bot 与 `agent.create.after` 重复建单，以及 `send` 按 `turnId` / FIFO 逐回合结算防队列塌缩）；支持多 Bot 委派（`@cto`、`@ops`）与审核裁决协议、委派挂起与巡检感知活跃原生 `create_agent` 子节点（`bot_task_links`、`parentAgentId`、`waitingOn`，子节点异常关闭/失败经 15s 宽限期收敛为 `failed`）、按任务/Bot→Bot 隔离委派线程（`threadMode`: `auto | reuse_caller | per_task | new_thread`，并行 `thr_del_tsk_*` 线程防 `bot_busy` 并移除标题兜底串台）、对活跃 `human` 话题原子手动切换 **Primary**（默认入口按 `显式 threadId → Primary → lastThreadByBot` 解析、归档/删除自动回退、在途委派与派发任务严格按原 `threadId` 回传、团队 Bot 私有记忆隔离实时生效）、`botWorkbenchUi` 设备持久化（上次活跃话题、LRU-50 草稿、Inspector Tab、分栏宽度）与 `botGraphShowHistory30d`，以及 `⋯` 菜单直达原生 Agent 会话。
2. **工作区身份归属与 Worktree 强制隔离**：通过 `team-collab.owner` 元数据标记成员或 `system-bot` 归属；开启 `enforceWorktreeOnCreate` 后，在已有提交的本地 Git 主检出目录创建工作区时自动转换为独立 `worktree`，并由工作区内新建子代理继承归属。
3. **Git Worktree 凭据隔离与环境变量注入**：绑定成员至 Worktree 时启用 `extensions.worktreeConfig`，仅向该 Worktree 写入身份与凭据路由配置，不污染主仓库；会话启动（`agent.open.before`）按归属成员注入 `GIT_AUTHOR_*`、`GIT_COMMITTER_*`、`GH_TOKEN`、`GITEA_TOKEN`、`GITEA_INSTANCE_URL`、`GITEA_CLI_CONFIG_DIR`、`GITLAB_TOKEN` 及 `gt`/`tea` CLI 包装器 `PATH`。
4. **未认领工作区提交防护**：开启 `blockUnclaimedGitCommitPush` 后，未认领工作区及默认禁止直接提交的共享主检出目录会在交互式会话追加系统提示约束，并在 `agent.permission.before` 拦截 `git commit`、`git push`、`gh pr create`、`gt pr create` / `gt pr new` 与 `tea pr create`。
5. **SQLite 跨节点用量台账与脱敏摘要**：基于 Node.js 内置 `node:sqlite` 记录单轮用量、日汇总、停因分类与脱敏产出摘要，自动区分累计型与单轮重置型 Provider，支持多节点联邦聚合、日预算阈值告警与 CSV/JSON 导出。
6. **实时分诊与原地处置**：按 `(readerKey, agentId)` 隔离已读、异常指纹确认与 1 小时 Snooze 水位；抽样检测运行中会话的循环重复调用（`looping`）与卡死（`stuck`）；支持权限请求原地批准/拒绝（持久授权与跨成员操作强制二次确认）及 Prompt Cache 倒计时。
7. **团队侧边栏视图与安全批量归档**：通过 `addSidebarView` 将顶部 `BotDock` 与多节点工作区聚合侧边栏合二为一，支持按成员/分派 Bot/节点/项目/PR/状态/标签分组（多 Bot 参与单行渲染并附 `+N` 角标，不改变 `team-collab.owner` 的 Git 署名语义）、六维分面过滤与统一 **Bot 分派** 快捷筛选、命名保存视图（Saved Views）、链接定位页与分级校验的批量归档。
8. **多团队原地交接、锚定批注与流转看板**：支持向指定成员或 `@team:<slug>` 团队待领池交接，记录多跳 `handoff_events` 与文件/段落锚定批注并单向镜像至 `.paseo/HANDOFF.md`；流转看板按交接阶段或职能团队投影全部在线节点工作区。
9. **跨主机 Git 工作区 Handoff 与防脑裂锁**：通过异步 Job 与分片传输（优先 `PCH1` 顶层 `Uint8Array` 二进制帧，支持 Base64 降级）将 Git 工作区、交接历史、批注与 Agent 接续上下文迁移至目标主机，并按 Remote URL + Root Commit SHA 双指纹防错库写入；落地后源工作区进入 `team-collab.migrated-to` 只读锁定态，支持自动归档或人工强制解锁。

## 前置要求与信任边界

- **Paseo**：`>= 0.17.3`（已在 `paseo-plugin.json` 中声明）
- **Node.js**：`>= 22.13.0`（服务端直接依赖免实验参数的内置 `node:sqlite`）

> **信任边界提示**：Paseo 插件为非沙箱可信代码。执行 `paseo plugin install` 即表示信任该代码仓库；服务端代码以 Paseo 守护进程用户权限运行在宿主机上，客户端贡献运行在 Paseo App 进程内。

## 安装方式

插件仓库地址：`https://github.com/CoDevAI-cc/paseo-team-collab`

本插件在运行时**零第三方依赖**，仅引用 Paseo 宿主提供的模块与 Node.js 内置模块，安装时无需额外的 `build` 步骤。

### 1. 从 GitHub 直接安装

```bash
paseo plugin install git:CoDevAI-cc/paseo-team-collab
```

如需指定分支或标签：

```bash
paseo plugin install git:CoDevAI-cc/paseo-team-collab --ref main
```

### 2. 本地克隆目录安装（适合开发调试）

```bash
git clone https://github.com/CoDevAI-cc/paseo-team-collab.git
paseo plugin install /absolute/path/to/paseo-team-collab
```

本地修改源码后，使用以下命令重载插件实例：

```bash
paseo plugin reload team-collab
```

### 3. 启用与状态核验

确保目标守护进程的 `config.json` 已开启外部插件支持（修改后执行 `paseo reload`）：

```json
{
  "pluginsEnabled": true
}
```

核验插件运行状态为 `running`：

```bash
paseo plugin ls
```

## 入口与日常使用

各项操作的完整交互说明、策略默认值及宿主机/设备级数据归属请参阅 [用户指南](./docs/guide.zh-CN.md)。

- **插件设置页**：`Settings → Plugins → Team Collab & Bots`（插件 ID：`team-collab`），配置当前终端设备偏好（`sidebar-device-prefs`，含默认成员身份、**插件界面语言** 覆盖 `languageOverride`：`auto` | `zh-CN` | `en`，以及默认关闭的 **在顶栏显示 Bot Tasks 快捷入口** 开关 `showTasksHeaderButton`，其纯图标徽标仅统计需介入项与漂移告警任务），并维护成员名录、职能团队标识（如 `fe`、`be`、`qa`）、Git/SSH 凭据、保留天数、日预算阈值、任务完结线程自动归档冷却时长（`botThreadTaskAutoArchiveHours`，默认 `24`，设为 `0` 关闭）与防护策略开关（`enforceWorktreeOnCreate`、`blockUnclaimedGitCommitPush`、`allowSharedLocalCheckoutCommit`）。
- **侧边栏视图与 BotDock**：在 `Settings → Sidebar → Sidebar view` 中启用 **Team Collab & Bots** 侧边栏视图（`team-collab-workspaces`），即可在顶部使用 `BotDock` 并管理多节点工作区。
- **工作区斜杠命令**：
  - `/bot [list | <名称或 ID> [消息]]`：在任意工作区列出、打开或直接唤醒前台 Team Bots（设为 **后台运行（隐藏）** 的 Bot 不出现在 `BotDock`、输入框 `+ Bot` 与 `/bot` 中，但调度、事件订阅、委派、收件箱告警、进化提案与任务统计照常运行；可在 `BotDock` 菜单开启 **显示隐藏 Bot**，或在工作台顶部横幅点击 **在前台显示** 恢复）。
  - `/iam [@member | clear]`：将当前工作区认领给指定成员，或使用 `clear` / `none` 清除归属。
  - `/handoff [@member | @team:<slug>] [note]`：原地将当前工作区交接给成员或团队待领池；不带参数时直接打开交接面板。
- **工作区与文件面板**：工作区内提供交接面板（`team-collab-handoff`），打开 `HANDOFF.md` 时自动关联文件视图（`team-collab-handoff-file`）。
- **命令中心快捷入口**：
  - `team-collab-open-bots`：打开 Team Bots 工作台（`team-collab-bot-workbench`）
  - `team-collab-open-bot-graph`：打开 Bot 全局协同拓扑与任务推进图（`team-collab-bot-graph`）
  - `team-collab-open-usage`：打开团队中枢（默认进入实时分诊与用量台账 `team-usage`）
  - `team-collab-open-board`：直达多团队流转看板（`team-usage?tab=board`）
  - `team-collab-open-audit`：直达安全与权限审计页（`team-usage?tab=audit`）
  - `team-collab-open-handoff`：打开当前工作区交接面板
  - `team-collab-find-links`：按 `#PR`、`!MR`、`#Issue`、分支或 `:port` 检索定位工作区（`team-collab-links`）
  - `team-collab-open-settings`：打开 Team Collab & Bots 插件设置页（`team-collab-settings`）

## 目录结构与运行时边界

| 路径                           | 职责与边界                                                                                                       |
| :----------------------------- | :--------------------------------------------------------------------------------------------------------------- |
| `paseo-plugin.json`            | 插件清单（ID、描述、多语言元数据、`icon`、`media` 与 `requirements.paseo >= 0.17.3`）                            |
| `assets/`                      | 插件图标（`logo.svg`、`logo-mono.svg`、`logo.png`）与脱敏界面截图（`assets/screenshots/*.png`）                  |
| `OVERVIEW.md`                  | 插件功能概览与已知边界说明（英文，配合 `OVERVIEW.zh-CN.md` 用于插件市场与宿主详情页展示）                        |
| `index.client.tsx` + `client/` | Paseo App 客户端贡献（侧边栏视图、交接面板、流转看板、分诊与用量页面、斜杠命令、跨节点状态编排）                 |
| `index.server.ts` + `server/`  | Paseo 守护进程服务端逻辑（生命周期 Hook、RPC 处理器、Git Worktree 凭据配置、SQLite 台账、跨主机导出/导入协调器） |
| `shared/`                      | 客户端与服务端共享的 Zod RPC 契约、设置 Schema、看板/侧边栏纯函数模型与脱敏分类器                                |
| `preview/`                     | 仅限本地开发使用的脱敏 Vite + React Native Web 预览沙箱（`npm run preview`，不随分发包打包）                     |
| `tests/`                       | Vitest 单元测试、组件交互测试、宿主模块边界与资产保密合规校验测试（不随运行时分发包打包）                        |

## 本地数据与安全说明

- **凭据存储**：`<PASEO_HOME>/plugin-data/team-collab/secrets.json`，创建与写入时设置文件权限 `0600`；所有对外 RPC 仅返回掩码预览，Token 不写入 `.git/config`。
- **台账数据库**：`<PASEO_HOME>/plugin-data/team-collab/usage.sqlite`，权限 `0600`，存储 `turn_events`、`daily_rollups`、`member_read_receipts`、`workspace_handoffs`、`handoff_events`、`handoff_annotations`、`budget_alert_events` 与 `audit_events`。
- **交接镜像文件**：`<worktree>/.paseo/HANDOFF.md` 写入前执行敏感凭据脱敏并拒绝符号链接，同时写入 `<gitCommonDir>/info/exclude` 本地忽略规则，不改动仓库 `.gitignore`。
- **权限边界**：`0600` 权限用于同一受信宿主机内的多成员防串号与凭据隔离，不替代操作系统级多租户沙箱。

## 标准版 Paseo 兼容与已知边界

| 场景                                   | 标准版（upstream）Paseo 下的实际行为                                                                                                                                                                                                                                              |
| :------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 跨主机 Handoff 传输通道                | 探测到宿主机未暴露 `plugins.invoke` 时，`probe` 返回 `supportsDaemonDirect: false`，客户端自动走 App 客户端分片中转通道（`app_relay`）；即使先尝试直连失败，也会复用同一 `transferId` 自动降级完成传输。                                                                          |
| 设备级按归属成员通知过滤               | 宿主未提供自定义通知过滤协议时，设置页对应模块自动降级为只读提示，不影响其他功能。                                                                                                                                                                                                |
| `agent.create.before` 归属识别         | 不依赖自定义扩展字段 `request.labels`；当标准版 `agent.open.before` 携带 `request.labels`（如 `gitea-workflow`）且 `request.metadata` 缺少归属时，采用非阻塞 fire-and-forget 异步回写 `team-collab.owner`（不阻塞 Hook 生命周期）。                                               |
| `agent.lastUsage` 局部或空壳快照       | `UsageLedger` 忽略不含有限计数器的空壳对象（如 compact 后的纯 `contextWindowUsedTokens`），并对缺失 `totalCostUsd` 的部分快照按字段合并基线，避免误判单轮重置与重复计费。                                                                                                         |
| 共享主检出目录提交                     | 默认禁止在非 Worktree 的 Git 主检出目录直接提交或推送，需显式开启 `allowSharedLocalCheckoutCommit` 才会放行。                                                                                                                                                                     |
| 跨主机 Handoff 覆盖范围                | 仅支持至少包含一次提交（非 unborn HEAD）的 Git 仓库工作区；不传输 `.gitignore` 忽略文件、成员个人 Git 凭据或底层 Agent CLI 私有会话状态。                                                                                                                                         |
| 插件界面语言覆盖（`languageOverride`） | 默认 `auto` 跟随宿主传入的语言。当宿主页面在中文应用设置下仍传入英文标签时，可在 **Settings → Plugins → Team Collab & Bots → 当前终端 → 插件界面语言** 选择 `简体中文` 或 `English`，在当前设备上覆盖全部插件界面的显示语言（保存在 `sidebar-device-prefs`，保持 `version: 1`）。 |

## 本地开发、测试与打包

### 开发校验

```bash
npm install
npm run typecheck
npm test
npm run lint
npm run format:check
npm run pack:check
npm run preview          # 启动全虚构脱敏示例预览：http://127.0.0.1:5179
```

### 打包验证

```bash
npm pack --ignore-scripts
```

打包输出仅包含 `package.json` 的 `files` 白名单内容（`paseo-plugin.json`、`OVERVIEW.md`、`OVERVIEW.*.md`、`README.md`、`README.*.md`、`LICENSE`、`assets/`、`index.client.tsx`、`index.server.ts`、`client/`、`server/`、`shared/`），不包含 `preview/`、`tests/`、`vitest.config.ts` 等开发期文件。

### 版本与 Tag 发布规范

本项目采用 **SemVer 2.0.0**（`MAJOR.MINOR.PATCH`）与小写 `v` 前缀的 Git Tag（`vX.Y.Z`，如 `v0.1.0`），并与 `package.json` 的 `version` 及 README 版本徽章保持严格一致。推送 `v*` 标签将自动触发 [`.github/workflows/release.yml`](./.github/workflows/release.yml) 执行标签一致性校验与全量门禁测试。完整的发版、Schema 演进与截图脱敏规范见 [RELEASING.md](./RELEASING.md)。

### 后续发布至 npm / Paseo Registry

当前 `package.json` 保留 `"private": true` 以防止误发布。如需正式发布到 npm 或提交至 Paseo Registry：

1. 将 `package.json` 中的 `name` 调整为自有可发布的 npm scope，并移除 `"private": true`。
2. 核对 `paseo-plugin.json` 版本要求与 `OVERVIEW.md` / `OVERVIEW.zh-CN.md`（用于插件市场详情页展示）。
3. 执行 `npm run typecheck && npm test && npm run pack:check` 核验打包清单无误后，运行 `npm publish --access public`。

## 许可证

本项目采用 Apache License 2.0 开源协议，详见 [LICENSE](./LICENSE)。
