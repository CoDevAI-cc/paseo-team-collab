<img src="../assets/logo.svg" width="64" height="64" alt="Team Collab logo">

# Team Collab 用户指南

本指南说明 Team Collab 的各项日常操作、工作流细节与数据归属。安装与架构边界请参阅 [README.zh-CN.md](../README.zh-CN.md)。

## 1. 配置团队成员名录与防护策略

在 Paseo 中打开 **Settings → Plugins → Team Collab**（或通过命令中心执行 `team-collab-open-settings`）。

### 成员名录（宿主机级 `team-collab` 配置）

- **Member ID**：小写标识，匹配 `/^[a-z0-9][a-z0-9._-]{0,63}$/`（用于 `/iam` 认领、Worktree 隔离及 SQLite 用量台账归因）。
- **Name & Email**：认领工作区时写入该 Worktree 局部的 Git `user.name` 与 `user.email`。
- **职能团队（Teams）**：逗号分隔的团队标识（如 `fe`、`be`、`qa`、`ops`），用于 `@team:<slug>` 团队待领池交接与流转看板分组。
- **Git 凭据（`secrets.json`，权限 `0600`）**：可为成员配置独立的 SSH 私钥路径（`core.sshCommand`）与只写 GitHub / Gitea / GitLab Token（在 `agent.open.before` 时注入 `GH_TOKEN`、`GITEA_TOKEN`、`GITLAB_TOKEN` 与成员专属 `tea` CLI 包装器 `PATH`）。所有读取 RPC 仅返回掩码预览，不回传明文。
- **从宿主机导入账号**：自动扫描宿主机 `~/.ssh/*`、本机 `gh`/`tea` 配置及 `~/.gitconfig`，辅助快速录入成员信息。

### 防护与台账策略开关

| 配置项                           | 默认值  | 行为说明                                                                                              |
| :------------------------------- | :------ | :---------------------------------------------------------------------------------------------------- |
| `enforceWorktreeOnCreate`        | `true`  | 对已有提交的本地 Git 主检出目录创建工作区时，自动强制转换为独立 `worktree` 分支。                     |
| `blockUnclaimedGitCommitPush`    | `true`  | 在未认领工作区的交互会话追加守护提示，并在权限阶段拦截 `git commit`、`git push`、`gh/tea pr create`。 |
| `allowSharedLocalCheckoutCommit` | `false` | 默认禁止在非 Worktree 的 Git 主检出目录直接提交或推送，需显式开启才放行。                             |
| `retentionDays`                  | `90`    | 成员用量台账（`turn_events`）保留天数（7–3650 天）。                                                  |
| `auditRetentionDays`             | `180`   | 安全与权限治理审计日志（`audit_events`）保留天数（7–3650 天）。                                       |
| `dailyMemberBudgetUsd`           | `0`     | 单成员每日费用告警阈值（USD，`0` 表示关闭）。                                                         |
| `dailyWorkspaceBudgetUsd`        | `0`     | 单工作区每日费用告警阈值（USD，`0` 表示关闭）。                                                       |

## 2. 工作区认领与 Worktree 隔离

- **新建工作区**：在 New Workspace 界面通过 **Workspace Owner** 选择成员或 `system-bot`。若项目为已有提交的 Git 仓库且开启 `enforceWorktreeOnCreate`，将自动创建独立 `worktree` 并启用 `extensions.worktreeConfig`。
- **已有工作区**：
  - 点击工作区顶栏归属徽章或未认领 Composer 提示胶囊完成认领；
  - 或使用斜杠命令 `/iam @alice` 认领，使用 `/iam clear` / `/iam none` 取消归属。
- **子代理继承与无人值守任务**：工作区内派生的子代理自动继承工作区归属成员；`gitea-workflow` 等自动任务先按 Assignee 匹配成员名录，未匹配时回退为 `system-bot`。
- **运行中切换归属**：若切换工作区归属时存在正在运行的 Turn，插件会等待 `agent.turn.after` 结束后再刷新会话上下文，避免中断当前输出。

## 3. 团队侧边栏视图（`team-collab-workspaces`）

在 **Settings → Sidebar → Sidebar view** 中选择 Team Collab 侧边栏视图。

- **分组（Group）**：支持按 **归属成员**、**宿主机**、**项目**、**PR 状态**、**活跃状态** 或 **不分组** 排列。
- **排序（Sort）**：支持按 **最近活跃**、**名称** 或 **最新创建** 排序。
- **过滤与命名视图**：支持按归属成员、职能团队（`@team:<slug>`）、节点、PR/MR 状态与运行状态进行五维过滤；支持置顶常用工作区/分组，并将组合保存为团队共享的 **Saved Views**。
- **显示密度与字段控制**：切换 **紧凑**、**标准** 或 **自定义** 字段（项目分支、进度与耗时、PR 冲突、关联 Issue、端口、初始化状态、标签、模型与模式、Diff 统计、后台任务、工作区备注、产出摘要），可调整标题行数（1–3 行）、标签上限（`1`、`2`、`3`、`all`）及吸顶分组标题（`stickyHeaders`）。
- **行内编辑与安全批量归档**：悬停工作区行可快速设置图标/颜色、280 字符内备注或重命名；批量归档前会执行分级检查，提示存在运行中代理、未提交改动或未合并分支的工作区。

## 4. 原地交接、锚定批注与流转看板

通过工作区右侧 **Handoff** 面板（`team-collab-handoff`）、打开 `.paseo/HANDOFF.md` 文件或执行 `/handoff` 进入。

- **斜杠命令**：
  - `/handoff`：打开当前工作区交接面板。
  - `/handoff @bob 请复查鉴权单测`：直接交接给成员 `bob`。
  - `/handoff @team:qa 请验证发布分支`：推送至 `@team:qa` 团队待领池。
- **运行中代理保护**：若目标工作区仍有运行中 Agent，交接前会提示确认是否中断（`interruptRunning`），避免误切归属。
- **文件锚定批注与镜像**：支持添加全局或锚定特定文件/行段的审核批注（`open` / `resolved`）。每次交接或批注变更都会脱敏后单向写入 `<worktree>/.paseo/HANDOFF.md`（拒绝符号链接，并通过 `<gitCommonDir>/info/exclude` 局部忽略，不修改仓库 `.gitignore`）。
- **多团队流转看板（`team-collab-open-board`）**：按 **阶段视图**（进行中 / 待交接审阅 `handed_off` / 退回修改 `changes_requested` / 已合并）或 **团队视图**（各 `@team:<slug>` 职能列）聚合全部在线节点的工作区。

## 5. 跨主机 Git 工作区 Handoff

在 Handoff 面板中选择目标在线宿主机即可迁移活跃 Git 工作区：

1. **探测与预检**：自动探测目标节点是否支持守护进程直连传输（`plugins.invoke`），不支持时自动切换 App 客户端分片中转（`app_relay`）；同时校验规范化 Remote URL 与 Git Root Commit SHA 双指纹，严防写入错误仓库。
2. **增量打包与传输**：打包分支提交（`git bundle`）、工作区脏改补丁（`--binary --full-index`）及未忽略的未跟踪文件（拒绝工作树外符号链接），同步携带 `handoff_events`、批注、`.paseo/HANDOFF.md` 与 Agent 接续上下文。分片优先使用 `PCH1` 二进制 `Uint8Array` 帧并在必要时降级 Base64。
3. **源端确认与防脑裂锁**：目标端校验与创建成功后，源工作区会被标记为 `team-collab.migrated-to` 只读锁定状态（可选自动归档）。被锁定的源工作区拒绝再次变更，除非显式执行 **强制解锁**。
4. **适用范围**：要求仓库至少有一次提交（非 unborn `HEAD`）；不传输 `.gitignore` 忽略文件（建议目标项目使用 `.worktreeinclude`）、成员个人 Git 凭据或底层 Agent CLI 私有本地会话文件。

## 6. 跨节点实时分诊、用量台账与审计日志

通过侧边栏底部入口或命令中心（`team-collab-open-usage`、`team-collab-open-audit`）打开团队中枢。

- **实时分诊（Live Triage）**：按 `(readerKey, agentId)` 隔离每个使用者的已读水位、异常指纹确认与 1 小时 Snooze 状态；自动识别 `waiting_permission`、`looping`（连续重复调用）、`stuck`、`waiting_input` 与 `failed`，并估算 Prompt Cache 剩余保鲜倒计时。
- **原地处置与二次确认**：可在分诊队列直接批准或拒绝合规的权限请求；涉及持久授权（`always` / `session` / `workspace`）或跨成员干预时强制要求二次确认，并全量写入审计日志。
- **用量台账（Usage Ledger）**：跨节点汇总按成员、模型、分支与日期维度的 Token 消耗、缓存读写与估算费用，支持导出 CSV / JSON。
- **审计日志（Audit Log）**：留存权限处置、原地/跨主机交接及未认领提交拦截记录，支持筛选与 CSV / JSON 导出。

## 7. 数据归属与存储位置

| 作用域                   | 存储路径                                                      | 存储内容                                                         |
| :----------------------- | :------------------------------------------------------------ | :--------------------------------------------------------------- |
| **宿主机级（插件设置）** | Paseo `host` 设置（`team-collab`）                            | 成员名录（非密钥字段）、策略开关、保留周期、日预算阈值。         |
| **宿主机级（凭据文件）** | `<PASEO_HOME>/plugin-data/team-collab/secrets.json`（`0600`） | 成员 SSH 私钥路径与 Git 平台 Token（永不以明文经 RPC 返回）。    |
| **宿主机级（SQLite）**   | `<PASEO_HOME>/plugin-data/team-collab/usage.sqlite`（`0600`） | 单轮用量、日汇总、已读水位、交接事件、批注、预算告警与审计事件。 |
| **宿主机级（共享视图）** | `<PASEO_HOME>/plugin-data/team-collab/saved-views.json`       | 团队共享的侧边栏命名保存视图。                                   |
| **设备级（当前客户端）** | Paseo `device` 设置（`sidebar-device-prefs`）与本地状态       | 当前操作者身份切换、侧边栏分组/排序/显示密度/置顶偏好。          |
