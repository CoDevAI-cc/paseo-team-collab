# Team Collab

Team Collab 为单机或多节点共享 Paseo 守护进程的多人研发环境提供工作区身份归属、Git Worktree 凭据隔离、未认领提交拦截、多人隔离的实时分诊与原地处置中枢、工作区交接简报以及按成员维度的跨节点用量台账与日预算防线。

## 核心机制

### 1. 工作区身份归属与继承

- 每个工作区通过 `team-collab.owner` 元数据记录当前归属成员（`member`）或自动化系统身份（`system-bot`）。
- 开启 `enforceWorktreeOnCreate` 后，基于已包含提交记录的本地 Git 主检出目录创建工作区时，自动转换为独立 `worktree` 分支工作区；非 Git 目录与空仓库保持原创建方式不变。
- 工作区内新建的子代理自动继承所属工作区的成员身份；包含无人值守工作流标记（如 `gitea-workflow`）的自动化任务优先按指派人匹配成员名录，未匹配时归入 `system-bot`。

### 2. Git Worktree 配置与凭据隔离

- 绑定成员至独立 Worktree 时，插件启用 `extensions.worktreeConfig`，仅向当前 Worktree 写入 `user.name`、`user.email`、`core.sshCommand`、`credential.helper` 与按需转换的 `url.<https>/.pushInsteadOf`，不修改主检出仓库配置。
- 成员 Token 与 SSH 密钥路径集中保存在 `<PASEO_HOME>/plugin-data/team-collab/secrets.json`（文件权限 `0600`），所有对外 RPC 仅返回掩码预览，不写入 `.git` 目录配置文件。
- 会话启动（`agent.open.before`）时按有效归属成员注入 `GIT_AUTHOR_*`、`GIT_COMMITTER_*`、`GH_TOKEN`、`GITEA_TOKEN` 及专属 `tea` CLI 包装器 `PATH`。

### 3. 未认领工作区提交防护

- 开启 `blockUnclaimedGitCommitPush` 后，未认领工作区及默认禁止直接提交的共享主检出目录会在交互式会话追加系统提示词约束，并在 `agent.permission.before` 阶段拦截 `git commit`、`git push`、`gh pr create` 与 `tea pr create` 审批请求。

### 4. SQLite 跨节点用量台账、脱敏产出摘要与交接简报

- 基于 Node.js 内置 `node:sqlite` 在 `<PASEO_HOME>/plugin-data/team-collab/usage.sqlite`（权限 `0600`）维护 `turn_events`、`daily_rollups`、`member_read_receipts`、`workspace_handoffs` 与 `budget_alert_events`。
- 在 `agent.turn.after` 复用单次 `wholeTurns: true` 尾页拉取，纯规则零附加 LLM 开销提取提问摘要、脱敏结果摘要、改动文件列表、工具调用统计、PR/MR 链接、停因分类（`completed / asks_user / quota / unfinished / silent / failed / canceled`）与续推句式引用；凭据掩码自动脱敏 Bearer Token、`sk-*`、`ghp_*`、`glpat-*`、URL 内嵌口令及私钥片段。
- 发生归属变更或查看工作区详情时聚合生成工作区交接简报（上一任成员、分支与脏状态、产出摘要、改动文件、PR/MR 链接与阻塞项），在分诊详情、顶栏归属人弹层与侧边栏 0.5 秒悬停详情卡中支持一键复制。
- 自动识别累计型与单轮重置型 Provider 的 Token/费用增量，按 `retentionDays` 清理过期单轮明细并保留历史日汇总，支持跨多节点联邦汇总与 CSV/JSON 导出。

### 5. 多人隔离实时分诊、原地处置与轻量缓存倒计时

- 升级原 `team-usage` 路由为「实时分诊 + 用量台账」双视图中枢，通过跨节点注册表并发聚合全部在线节点态势（支持切换单节点过滤；对未升级新 RPC 的旧版远端节点自动降级为「基础观测模式」且不中断渲染）。
- 按 `(readerKey, agentId)`（`member:<id>` 或客户端持久化的 `device:<id>`）独立持久化已读、知道了（异常指纹确认）与 1 小时稍后处理（Snooze）水位，多人操作互不串扰；全程严格守卫已卸载会话（`status === "closed"`）绝不唤醒底层进程。
- 对本进程见证存活的运行中会话执行 30 秒节流抽样（无读者 10 分钟自动休眠），识别连续重复工具调用/乒乓/参数契约报错（`looping`）及长时间卡死（`stuck`），并在父会话存在活跃子代理时自动抑制父会话提前进入未读。
- 支持对 `tool` 与带显式动作的 `mode` 请求执行原地批准/拒绝（执行前后 `refresh()` 校验，持久授权如 `Always Allow` 与跨成员操作强制内联二次确认，跨成员支持「仅代为执行」或「接管归属并执行」）；`plan` 与 `question` 跳转原会话页；快捷续推与单行回复在发送前校验轮次标识拦截跨轮过期回复。
- 对近 6 小时活跃 Claude 系会话通过 `O_NOFOLLOW` 阶梯尾读（`<= 1MB`）计算 `5m / 1h` Prompt Cache 精确倒计时与压缩冷却态，对其他缓存命中 Provider 提供估算倒计时；支持成员与工作区单日预算阈值（`80%` 视觉预警、`100%` 每日一次去重通知）。

### 6. 团队协作工作区侧边栏与设备级通知过滤

- 通过 `addSidebarView` 提供可选的 **Team Collab** 侧边栏视图（在 `Settings → Sidebar → Sidebar view` 中启用），多节点同时安装本插件时自动选举单一主视图实例并聚合全部已连接节点的工作区。
- 默认按归属成员分组，整合当前成员视角待办/未读计数、分组头单日预算 `80% / 100%` 预警色标、工作区行单个最高优先级紧急标记（待审批 > 追问 > 异常停因 > 打转/卡死 > 未读 > 缓存倒计时）、一键认领、拖拽交接、防误触二次确认、历史前进/后退导航以及含交接简报复制的 0.5 秒悬停详情面板。
- 支持在设置页为当前设备配置按归属成员的通知过滤（`all` / `selected`）并一键同步至全部在线节点。

## 已知边界

- `secrets.json` 与 `usage.sqlite` 采用宿主机文件系统 `0600` 权限保护，面向同一受信研发节点上的团队协作与身份防串号场景，不替代操作系统级多租户强隔离沙箱。
- 共享主检出目录（Main Checkout）默认不允许直接提交，如需在非 Worktree 主目录提交需显式开启 `allowSharedLocalCheckoutCommit`。
