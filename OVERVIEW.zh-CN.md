# Team Collab & Bots

**Team Collab & Bots**（插件 ID 保持 `team-collab`）面向单机或多节点共享 Paseo 守护进程的研发团队，让**人类成员与自主 Team Bots** 在同一工作台并肩协作——将多 Bot 委派编排与 5-Tab 认知/技能工作台，与工作区归属追踪、Git Worktree 凭据隔离、未认领提交拦截、实时分诊、交接流转看板、跨主机 Git 搬运及本地 SQLite 用量台账融为一体。

## 核心能力

- **自主 Team Bots、结构化任务清单与协作拓扑图**：跨节点托管个人与团队共享 Bot（涵盖 `BotDock`、`ThreadPicker`、`InboxSheet`、支持一句话生成 `SOUL.md`/`AGENTS.md` 草稿与折叠编辑 `AGENTS.md` 的编辑器、集成结构化 `Tasks` 任务清单与 `Setup` / `Knowledge` / `Memory` / `Capabilities` / `Runtime` 面板的工作台，以及 **Bot 全局协同拓扑与任务推进图**）。每个 Bot 拥有独立 `SOUL.md`、`AGENTS.md`、继承/局部 `USER.md` 画像、只读 `knowledge/`、FTS5/Mem0 分层记忆、`SKILL.md` 技能包、MCP 绑定、支持 IANA 时区的定时/事件触发（`bot_manage_schedule` 支持 `timezone`、`effectiveTimezone` 与带偏移 `nextRunAt`，支持 `notifyMemberIds` / `notifySeverity` 在 `source: "schedule"` 运行终态结算后复用 `BotNotifier.notifyTeammates()` 站内原生通知与声音告警自动通知（不触发外发 Webhook），以及专属线程创建失败回落主线程时写入 `delivery: "primary_fallback"` / `fallbackReason`、向所有者发送告警并在 Recent Runs/`InboxSheet` 显示徽标）、外发 Webhook 与预算熔断护栏。结构化任务统一存入 `bots.sqlite`，分离执行态与业务态（失败与阻塞权限亮红 `needs_review`，干净结束降级为中性 `pending_confirm`，并支持 10 分钟空闲自动催办对账、原生 `isUnattended` 优先的无人值守子 Agent `modeId` 护栏及终态残留子 Agent 检测与保护归档），在多步任务/派发/委派/`agent.create.after` 时自动补建并在会话开头注入精简任务摘要；全局拓扑按三层展示纯动态活跃/近 30 天协作连线（左列排除一次性 `dispatch:*` 回调噪音、成员卡展示 Bot 生命周期摘要、Bot 卡片展示可展开活跃线程摘要与待回复直达及 `+N 更多` 抽屉溢出）、归档 `+N` 折叠与原地权限审批，并与单根任务 Kahn DAG / Bot 泳道推进图（含精简关联线程标与详情抽屉一键跳回）双向联动，严格按成员隔离私有 Bot 隐私。支持任务与 `human` 线程双向生命周期联动（全后代子任务树完成判定，主线程/钉选/零任务豁免，可调 24h 两级冷却与 6 类安全护栏，可恢复 `"tasks_completed"` 软归档与反向自动恢复，以及任务手动关联/改绑/解绑线程）。内置五层跨层感知 AI 文本优化器（`AgentTextAssist`）、新建 Bot 默认未勾选的定时复盘学习开关（工作日 23:00）、v4 定期复盘与 5 目标进化提案（`soul` / `agents` / `user_override` / `private_skill` / `knowledge`，含旧模板升级审计 `bot.schedule.auto_refresh` 与去重）、以及跨 Bot 聚合的顶级「学习提案」Tab（`team-collab-bot-learning`，支持风险分级、展开 diff 审阅与仅限 `knowledge` 的原子批量采纳），并附带 `harness-curator` 种子模板（`server/bot-templates/harness-curator/`，4 个技能包与 36 题回归集/检查器）及可观测工具（`bot_usage_turns`、`bot_usage_summary` `groupBy="bot"`、上限 500 的 `bot_audit_recent` / 解除截断带 `turnId` 的 `bot_recent_work_digest`，以及 `bot_dispatch_agent` 创建强制前台 `background: false` 并透传 `labels`/`thinkingOptionId`/`systemPrompt`、自动写入 `paseo.parent-agent-id` 防自动挂载 Bot 与 `agent.create.after` 重复建单，以及 `send` 按 `turnId`/FIFO 逐回合结算防队列塌缩）；支持多 Bot 委派（`@cto`、`@ops`）与审核裁决、委派挂起与巡检感知活跃原生 `create_agent` 子节点（异常关闭/失败经 15s 宽限期收敛为 `failed`）、按任务/Bot→Bot 委派线程隔离（`threadMode`）、对活跃 `human` 话题原子手动切换 **Primary**（按 `显式 threadId → Primary → lastThreadByBot` 默认打开、归档/删除自动回退、在途任务严格按原 `threadId` 回传、团队 Bot 私有记忆隔离实时生效）、`botWorkbenchUi` / `botGraphShowHistory30d` 设备级持久化及原生会话直达。并支持将 Bot 设为 **后台运行（隐藏）**（从 `BotDock`、输入框 `+ Bot` 与 `/bot` 隐藏，调度、事件订阅、委派、收件箱告警、进化提案与任务统计照常运行；可在 `BotDock` 菜单持久化开启 **显示隐藏 Bot**，并在工作台横幅点击 **在前台显示** 恢复）。
- **工作区归属与 Worktree 隔离**：为工作区与子代理记录归属成员（或 `system-bot`）；开启 `enforceWorktreeOnCreate` 后自动将主检出目录创建转为独立 Git Worktree，并仅在 Worktree 级别写入 Git 身份与凭据配置（`extensions.worktreeConfig`）。
- **未认领提交与推送防护**：开启 `blockUnclaimedGitCommitPush` 后，在未认领工作区与禁止直接提交的共享主检出目录追加提示词约束，并在权限审批阶段拦截 `git commit`、`git push`、`gh pr create`、`gt pr create` / `gt pr new` 与 `tea pr create`。
- **团队侧边栏、BotDock 与保存视图**：提供可选的 **Team Collab & Bots** 侧边栏视图（在 `Settings → Sidebar → Sidebar view` 开启），将顶部 `BotDock` 与多维分组工作区（成员、分派 Bot、主机、项目、PR 状态、活跃度、标签、平铺；多 Bot 参与单行渲染并附 `+N` 角标，保留 `team-collab.owner` Git 署名语义）、六维分面过滤与统一 **Bot 分派** 快捷筛选、跨节点同步的 Saved Views、`#PR` / `!MR` / `#Issue` / `:port` 链接速查及分级风险校验批量归档融为一体。
- **实时分诊、交接看板与用量台账**：通过多节点 `team-usage` 中枢整合按阅读者隔离的实时分诊（原地审批、循环/卡死检测、Prompt Cache 倒计时、日预算预警）、多团队工作区交接（`@team:<slug>` 待领池、锚定批注、`.paseo/HANDOFF.md` 单向镜像与流转看板）以及按成员维度的 Token/费用台账与 CSV/JSON 导出。
- **跨主机 Git 工作区 Handoff**：面向已有提交的 Git Worktree，通过增量 `git bundle`、二进制补丁与非忽略未跟踪文件包在已连接 Paseo 主机间安全搬运工作区，具备 Remote + 根提交双指纹匹配、血缘复用与失败自动回滚。

## 快速配置

1. 打开 **Settings → Team Collab & Bots** 检查或编辑团队成员名录、职能团队标签（如 `fe`、`be`、`qa`）、各成员的 Git Token 或 SSH 密钥路径、**当前终端** 设备偏好（默认成员身份与 **插件界面语言** 覆盖 `languageOverride`：`auto` | `zh-CN` | `en`），以及 **侧边栏视图** 下默认关闭的 **在顶栏显示 Bot Tasks 快捷入口** 开关（`showTasksHeaderButton`，徽标仅统计需介入项与漂移告警任务）。
2. 在 **Settings → Sidebar → Sidebar view** 启用 **Team Collab & Bots** 侧边栏视图，展示顶部 `BotDock` 与团队工作区视图。
3. 从顶部 `BotDock`（或 `/bot`、`team-collab-open-bots`）创建或挂载首批 **Team Bots**，配置 Soul、分层记忆、技能包、委派角色与日预算护栏（新建时支持一句话并发生成 `SOUL.md` 与 `AGENTS.md` 草稿）。
4. 按节点配置协作策略（`enforceWorktreeOnCreate`、`blockUnclaimedGitCommitPush`、`allowSharedLocalCheckoutCommit`、数据保留天数与日预算阈值）。

## 宿主机凭据发现、存储与数据处理说明

在宿主机安装前，请注意本插件会读取的本地配置、凭据存储方式、外发请求及工作区数据范围：

- **读取的本机配置与触发时机**：
  - **守护进程启动时**：读取本机 `gt`（`$GITEA_CLI_CONFIG_DIR`、`$XDG_CONFIG_HOME/gitea-cli`、`~/Library/Application Support/gitea-cli`、`~/.config/gitea-cli` 下的 `config.yml`/`hosts.yml`，`file` 凭据读 `credentials/*.json`，`keyring` 凭据经异步 `gt auth token` 读取）、兼容旧版 `tea`（`~/Library/Application Support/tea/config.yml`、`$XDG_CONFIG_HOME/tea/config.yml`、`~/.config/tea/config.yml`）、`gh`（`$XDG_CONFIG_HOME/gh/hosts.yml`、`~/.config/gh/hosts.yml`）与 `glab`（`~/Library/Application Support/glab-cli/config.yml`、`$XDG_CONFIG_HOME/glab-cli/config.yml`、`~/.config/glab-cli/config.yml`）CLI 配置，以及全局 Git 身份（`git config --global user.name` 与 `user.email`）。
  - **打开成员名录/设置或同步本机账号时**（名录状态与本机账号同步 RPC）：重新读取上述 CLI 配置与全局 Git 身份，并列出 `~/.ssh` 目录下的候选密钥**文件名**（不读取私钥文件内容）。
- **首次自动初始化与明文存储**：
  - 当成员名录为空且尚未初始化时，插件会自动从已发现的 CLI 账号创建初始成员，并在无需人工操作的情况下将已发现的 Token（及配置中的 SSH 密钥路径）复制到 `<PASEO_HOME>/plugin-data/team-collab/secrets.json`。
  - `secrets.json` 为文件系统权限 `0600` 保护的**明文 JSON**；为成员生成的独立 `gt`（`gitea-cli/{config.yml,hosts.yml,credentials/*.json}`）及兼容 `tea` CLI 配置同样为 `0600` 权限的明文文件。Token 不会写入 `.git` 配置文件，对外 RPC 仅返回掩码预览。
- **对外网络请求**：
  - 对每个带有 Token 与服务地址的 `gt` 或旧版 `tea` 登录项，插件会在启动与名录/同步 RPC 期间向该登录项对应的 Gitea 服务器发起 `GET <login URL>/api/v1/user`（携带 `Authorization: token <token>`）以查询用户名、显示名与邮箱。
  - 跨主机 Handoff 在目标主机尚无对应仓库时会执行 `git clone`。插件不包含遥测，也不向第三方或作者服务器发送任何数据。
- **注入 Agent 会话的环境变量**：
  - 在 `agent.open.before` 阶段，插件会向启动的 Agent 注入工作区归属成员的 `GIT_AUTHOR_NAME`、`GIT_AUTHOR_EMAIL`、`GIT_COMMITTER_NAME`、`GIT_COMMITTER_EMAIL`、`GIT_SSH_COMMAND`（配置 SSH 密钥时）、`GH_TOKEN`、`GITHUB_TOKEN`、`GITEA_TOKEN`、`GITEA_INSTANCE_URL`、`GITEA_CLI_CONFIG_DIR`、`GITLAB_TOKEN`、`GITLAB_HOST`（配置 GitLab Token 时），并在 `PATH` 前端追加该成员专属 `gt`/`tea` CLI 包装目录。
- **跨主机 Handoff 传输文件**：
  - 跨主机 Git 工作区搬运会将 Worktree 中**未被 `.gitignore` 忽略的未跟踪文件**（例如未被忽略的 `.env` 文件）连同未推送提交和工作区差异一并打包发送到目标 Paseo 主机。命中 `.gitignore` 的文件与嵌套 `.git` 目录会被排除，越界符号链接会被拒绝。
- **本地 SQLite 台账与脱敏**：
  - 轮次摘要、已读水位、交接历史、批注、预算预警与审计事件存储在 `<PASEO_HOME>/plugin-data/team-collab/usage.sqlite`（权限 `0600`），Team Bots 线程、FTS5 记忆与触发记录存储在 `<PASEO_HOME>/plugin-data/team-collab/bots/bots.sqlite`（权限 `0600`，Bot Webhook/MCP 凭据隔离在 `secrets.json` `botSecrets`）。提取的摘要与 `.paseo/HANDOFF.md` 镜像会自动脱敏 Bearer Token、`sk-*`、`ghp_*`、`glpat-*`、URL 内嵌口令与私钥块。

## 运行要求与已知边界

- 宿主机需安装 **Node.js `>=22.13.0`** 以启用内置 `node:sqlite`。
- `secrets.json` 与 `usage.sqlite` 依赖宿主机文件系统 `0600` 权限，面向受信共享节点的多人防串号场景，不替代操作系统级多租户隔离沙箱。
- 共享主检出目录默认禁止直接提交；如需允许，请显式开启 `allowSharedLocalCheckoutCommit`。
- 跨主机 Handoff 仅支持至少包含一次提交的 Git 仓库，不传输 `.gitignore` 忽略文件、成员个人 Git 凭据或底层 Agent CLI 私有会话状态。
- 在缺少 `plugins.invoke` 的标准版 Paseo 宿主机上，跨主机 Handoff 自动通过 App 客户端分片中转（`app_relay`），设备级按归属成员的通知过滤降级为只读提示。
