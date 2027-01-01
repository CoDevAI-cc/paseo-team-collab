<img src="../assets/logo.svg" width="64" height="64" alt="Team Collab & Bots logo">

# Team Collab & Bots 用户指南

本指南说明 **Team Collab & Bots**（插件 ID 保持 `team-collab`）的各项日常操作、工作流细节与数据归属。安装与架构边界请参阅 [README.zh-CN.md](../README.zh-CN.md)。

> **两大核心支柱**：
>
> 1. **自主 Team Bots（第 8 节）**：跨节点托管专职 Bot（`BotDock`、`ThreadPicker`、`InboxSheet`、5-Tab 工作台、多 Bot 委派 `@cto`/`@ops`、工作台状态持久化）。
> 2. **多人工作区与研发治理（第 1–7、9 节）**：成员归属、Git Worktree 凭据隔离、交接流转看板、实时分诊、SQLite 用量台账、听声辨人提示音与[模型路由策略与派发护栏](#9-模型路由策略与派发护栏)。

## 1. 配置团队成员名录与防护策略

在 Paseo 中打开 **Settings → Plugins → Team Collab & Bots**（或通过命令中心执行 `team-collab-open-settings`）。

- **当前终端偏好（`sidebar-device-prefs`）**：可设置当前终端默认成员身份，以及 **插件界面语言**（`languageOverride`：`auto` | `zh-CN` | `en`，默认 `auto` 跟随宿主语言；设为显式值时可覆盖全部插件界面的显示语言）。

### 成员名录（宿主机级 `team-collab` 配置）

- **Member ID**：小写标识，匹配 `/^[a-z0-9][a-z0-9._-]{0,63}$/`（用于 `/iam` 认领、Worktree 隔离及 SQLite 用量台账归因）。
- **Name & Email**：认领工作区时写入该 Worktree 局部的 Git `user.name` 与 `user.email`。
- **Hub 用户 ID（`hubUserId`，可选）**：正整数 Hub 用户 ID（保持 settings `version: 1` 向后兼容），用于 Gitea（`git.ezcloud.cc`）L1/L2 归属强校验与短期租约绑定；仅 GitHub 仓库不受此项限制。
- **职能团队（Teams）**：逗号分隔的团队标识（如 `fe`、`be`、`qa`、`ops`），用于 `@team:<slug>` 团队待领池交接与流转看板分组。
- **Git 凭据（`secrets.json`，权限 `0600`）与零落盘 Gitea UDS 助手**：可为成员配置独立的 SSH 私钥路径（`core.sshCommand`，GitHub 与非 Gitea 仓库保留）与只写 GitHub / GitLab Token（`agent.open.before` 时注入 `GH_TOKEN`、`GITLAB_TOKEN`）。对 Gitea（`git.ezcloud.cc`），插件不再生成 `cred-<memberId>.sh`、`gitea-cli/credentials/*.json` 或 `tea/config.yml`，也不向 Agent 环境注入 `GITEA_TOKEN` 或 Gitea `GIT_SSH_COMMAND`；改为在 Worktree 写入静态无密 `bin/git-cred-uds.mjs`（开启 `useHttpPath = true`）与 `url.<base>/.insteadOf`（SSH 自动改写 HTTPS 并清除 `core.sshCommand`），并通过 `bin/gitea-cli-uds.mjs` 包装 `gt`/`tea`（强制使用空隔离目录 `<dataDir>/xdg-empty`、拦截 `--config`），每次 Git HTTP 或 `gt`/`tea` 调用经 `<dataDir>/run/git-cred-<pid>.sock`（`0600`）向活跃 Hub `git_gitea` 短期租约单次换取凭据。所有读取 RPC 仅返回掩码预览，不回传明文。
- **从宿主机导入账号**：自动扫描宿主机 `~/.ssh/*`、`gh`、`glab`、`~/.gitconfig`，以及本机 `gt`/`tea` 的非敏感账号元信息（仅提取实例 URL 与用户名；已禁用全局 `gitea-cli`/`tea` keyring、文件凭据库与 YAML 明文 Token 回退，防止长效 Gitea PAT 被重新导入）。

### 防护与台账策略开关

| 配置项                           | 默认值  | 行为说明                                                                                                                                                |
| :------------------------------- | :------ | :------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enforceWorktreeOnCreate`        | `true`  | 对已有提交的本地 Git 主检出目录创建工作区时，自动强制转换为独立 `worktree` 分支。                                                                       |
| `blockUnclaimedGitCommitPush`    | `true`  | 在未认领工作区的交互会话追加守护提示，并在权限阶段拦截 `git commit`、`git push`、`gh/gt/tea pr create` 及 `gt pr new`。                                 |
| `allowSharedLocalCheckoutCommit` | `false` | 默认禁止在非 Worktree 的 Git 主检出目录直接提交或推送，需显式开启才放行。                                                                               |
| `retentionDays`                  | `90`    | 成员用量台账（`turn_events`）保留天数（7–3650 天）。                                                                                                    |
| `auditRetentionDays`             | `180`   | 安全与权限治理审计日志（`audit_events`）保留天数（7–3650 天）。                                                                                         |
| `dailyMemberBudgetUsd`           | `0`     | 单成员每日费用告警阈值（USD，`0` 表示关闭）。                                                                                                           |
| `dailyWorkspaceBudgetUsd`        | `0`     | 单工作区每日费用告警阈值（USD，`0` 表示关闭）。                                                                                                         |
| `botThreadTaskAutoArchiveHours`  | `24`    | 任务完结的 `human` 线程与无活跃关联任务的已结算 `delegation` 线程在静默多少小时后自动软归档（`0` 关闭，可在 Bot Guardrails 中覆盖；Primary/置顶豁免）。 |
| `hostAdminMemberIds`             | `[]`    | 可选的宿主机知识库管理员成员 ID 白名单；留空表示所有已启用花名册成员均可写入或删除 `host` 层知识，非空时仅白名单内已启用成员可写删。                    |
| `teamMetadata`                   | `{}`    | 按团队标识记录的元数据（含可选 `displayName`、`description` 与预留正整数 `hubGroupId`，Phase 1 仅本地持久化，不发起 Hub 请求）。                        |

## 2. 工作区认领与 Worktree 隔离

- **新建工作区**：在 New Workspace 界面通过 **Workspace Owner** 选择成员或 `system-bot`。若项目为已有提交的 Git 仓库且开启 `enforceWorktreeOnCreate`，将自动创建独立 `worktree` 并启用 `extensions.worktreeConfig`。
- **已有工作区**：
  - 点击工作区顶栏归属徽章或未认领 Composer 提示胶囊完成认领；
  - 或使用斜杠命令 `/iam @alice` 认领，使用 `/iam clear` / `/iam none` 取消归属。工作区已被真实成员认领后（`owner.kind === "member"`），`/iam`、`team_collab.workspace.assign.request`、`team_collab.handoff.create.request`、`bot_assign_workspace` 与 `bot_handoff_workspace`（含移交成员与移入团队池）默认拒绝跨人覆盖、强占或代释放，仅允许归属本人（`actorMemberId === owner.id`）操作或由可信 UI/RPC 显式传入 `handoffFromMemberId === owner.id` + `confirmed: true` 并记录交接审计（Bot 工具仅认 `triggeredByMemberId === owner.id`）。若当前设备已设置默认成员，`/iam` 不会静默切换本地默认身份，切换本地身份请前往 **Settings（设置）**。
- **Gitea（`git.ezcloud.cc`）L1+L2 强校验、Hub 短期租约与托管 Bot 守卫**：托管 Bot 的权限请求不再跳过 `AttributionGuard`。对 Gitea（`git.ezcloud.cc`）的 `git commit` / `git push` / `gt` / `tea` 写操作，强制校验三方一致（`actorMemberId === workspaceOwner.id === gitAuthorAndCommitter`，核验 `--worktree` 配置与命令内联署名，拦截 `GIT_CONFIG_*` / `GIT_DIR` / `GIT_WORK_TREE` / `GIT_SSH*` / `GITEA_TOKEN` / `TEAM_COLLAB_CRED_*` 环境变量覆写、`--git-dir`/`--work-tree`/`--exec-path`/`--namespace`、`gt`/`tea --config` 与直接绝对路径绕过 shim、非 `user.name`/`user.email` 的 `git -c` 及复合 `git config ... && git commit` 注入）、禁止 `SYSTEM_BOT` 代提、未绑定 `hubUserId` 一律 fail-closed，并经 `giteaLeaseVerifier` 实时核验 Hub 内存 `git_gitea` 短期租约持有人（`lease.member_user_id === member.hubUserId`）与目标 `owner/repo` 白名单。选项 A 下，`team` Bot 与无人值守定时任务（含 `personal` Bot 与 `team` Bot）均仅取 `triggeredByMemberId`，严禁回落 `ownerMemberId` 注册 UDS 凭据会话、申请 Hub 租约或向 Gitea 提交，缺失触发人时注入结构化等待授权提示。GitHub 仓库维持原有 SSH 与边界不受影响。
- **Gitea（`git.ezcloud.cc`）L1+L2 升级迁移、自动清理与诚实安全边界**：
  1. **升级迁移步骤**：先发版支持 Gitea 租约的 `codevai-hub` → 每位成员前往 Hub `#/account?tab=git-pats` 录入个人 `kind='git'` PAT → 在 **Team Collab 设置页** 为成员绑定正整数 `hubUserId`（设置 Schema 保持 `version: 1` 向后兼容）→ 为工作区激活 `4h` `git_gitea` 短期租约。
  2. **存量自动幂等清理**：插件在守护进程启动时剥离 `secrets.json` 中的存量 Gitea 长效 PAT（写入一次性脱敏标记 `giteaMigrationCompletedAt`、保留非敏感 Gitea 元信息并输出脱敏迁移提示日志），阻断后续通过 `SecretStore` 写回 Gitea PAT，删除 `<dataDir>/bin/cred-*.sh`、`bin/cred-helper.mjs`、`xdg/<memberId>/gitea-cli/credentials/*.json`、`xdg/<memberId>/gitea-cli/{config,hosts}.yml` 与 `xdg/<memberId>/tea/config.yml`，自动扫描活跃 Gitea Worktree，并阻断 `host-discovery` 从本机全局 `gitea-cli`/`tea` keyring 或 YAML 回退读取 Gitea Token；`applyOwnerToWorktree` 仅清理对应 Worktree 的旧 Gitea Git 配置（`cred-*.sh` helper、`url.<gitea>.*.(pushInsteadOf|insteadOf)` 与残留 Gitea `core.sshCommand`）及该成员的旧 shim 文件。GitHub（`gh` / 原生 SSH / 用户自定义 GitHub Worktree 配置）、GitLab、SSH 私钥与 `botSecrets` 均保持原样不受影响。
  3. **L1+L2 诚实安全边界（不承诺 L3）**：L1+L2 防护多人共享主机上的误绑、跨人静默强占、托管 Bot 绕过守卫、无人值守定时任务冒名提交，以及消除磁盘常驻明文 Gitea 长效 Token；但**不实施** L3 级独立 OS 账号隔离或独立 Git Push Proxy，同 OS UID 下拥有完整 shell 权限的恶意进程读内存或篡改宿主进程不在 L1+L2 承诺范围内。仅使用 GitHub 的仓库继续沿用原生 SSH / `gh auth` 边界，不会因未绑 `hubUserId` 被拦截。
- **子代理继承与无人值守任务**：工作区内派生的子代理自动继承工作区归属成员；`gitea-workflow` 等自动任务先按 Assignee 匹配成员名录，未匹配时回退为 `system-bot`。
- **运行中切换归属**：若切换工作区归属时存在正在运行的 Turn，插件会等待 `agent.turn.after` 结束后再刷新会话上下文，避免中断当前输出。

## 3. 团队侧边栏视图（`team-collab-workspaces`）

在 **Settings → Sidebar → Sidebar view** 中选择 **Team Collab & Bots** 侧边栏视图。

- **分组（Group）**：支持按 **归属成员**、**分派 Bot**、**宿主机**、**项目**、**PR 状态**、**活跃状态**、**标签** 或 **不分组** 排列。多 Bot 参与同一工作区时仅渲染 1 行并按「活跃 Agent → 活跃任务 → 首派 Bot → `@system-bot` 兜底 → **人工 / 未经 Bot 分派**」归组，其余参与 Bot 以 `+N` 角标展示；Git 凭据与提交署名仍严格归属 `team-collab.owner`。
- **排序（Sort）**：支持按 **最新交互**（仅计入用户发消息、回复提问与权限审批，不受后台轮次干扰）、**名称** 或 **最新创建** 排序，并可切换语义化排序方向（按时间排序提供 **最新优先 / 最旧优先**，按名称排序提供 **A → Z / Z → A**）。
- **过滤与命名视图**：支持按状态、节点、项目、标签、PR/MR 状态与 **分派 Bot** 进行六维过滤；快捷筛选 **Bot 分派** 统一匹配 `@system-bot` 与任意已分派 Bot；支持置顶常用工作区/分组，并将组合保存为团队共享的 **Saved Views**（兼容不含 `botIds` 的历史视图 JSON）。
- **显示密度与字段控制**：切换 **紧凑**、**标准** 或 **自定义** 字段（项目分支、进度与耗时、PR 冲突、关联 Issue、端口、初始化状态、标签、模型与模式、Diff 统计、后台任务、工作区备注、产出摘要），可调整标题行数（1–3 行）、标签上限（`1`、`2`、`3`、`all`）、吸顶分组标题（`stickyHeaders`）以及可选的 **在顶栏显示 Bot Tasks 快捷入口**（`showTasksHeaderButton`，默认关闭；开启后在工作区顶栏显示纯图标按钮，徽标仅统计需介入项与漂移告警任务）。
- **行内编辑、紧凑操作菜单与安全批量归档**：悬停工作区行可快速设置图标/颜色、查看详情或打开精简版 `...` 菜单——顶部提供快捷操作条（置顶 / 详情 / 外观 / PR），主菜单聚焦协作动作（**打开交接面板**、**认领 / 交接给成员** 内含 **释放归属**），并将重命名、按规则重命名、外观、备注、提示音与排序收拢至 **外观与编辑** 子菜单，底部提供并排 **复制路径 / 复制分支** 与常驻 **归档工作区**（按列表可视边界自动限高与向上翻转，避免被页脚或浮动跳转按钮遮挡）。批量归档前会执行分级检查，提示存在运行中代理、未提交改动或未合并分支的工作区。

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
- **用量台账（Usage Ledger）与 `models.dev` 费率兜底**：跨节点汇总按成员、模型、分支与日期维度的 Token 消耗、缓存读写与估算费用，支持导出 CSV / JSON。当 Agent 仅上报 Token 用量而未返回 `totalCostUsd` 时，Daemon 会基于本地 24h 缓存的 `models.dev` 目录（支持在设置中配置镜像地址与自定义单价覆写）自动估算费用，并在台账工具栏提供 **模型费率** 查询面板与 **补算 $0** 历史记录入口。
- **审计日志（Audit Log）**：留存权限处置、原地/跨主机交接及未认领提交拦截记录，支持筛选与 CSV / JSON 导出。

## 7. 多用户与多任务提示音系统

在 **Settings → Plugins → Team Collab & Bots** 的「提示音与听声辨人」分区配置（或通过命令中心与 `/sound` 快速控制）。

- **11 类精细事件分类**：
  - **等待确认（6 类）**：普通工具/模式审批（`waiting.permission_tool`）、高危/持久化审批（`waiting.permission_high_risk`）、计划方案审批（`waiting.permission_plan`）、结构化提问弹窗（`waiting.question_modal`）、对话末尾追问（`waiting.asks_user`）、团队交接/批注打回（`waiting.handoff`）。
  - **任务结果（5 类）**：正常完成（`task.completed`，支持短/长任务分级）、产出 PR/MR（`task.pr_created`）、异常失败/未完成（`task.failed`）、额度/速率受限（`task.quota`）、运行卡死/循环告警（`task.live_issue`）。
- **6 套零依赖内置音效包**：内置 `chime`（清脆风铃）、`marimba`（温润木琴）、`bell`（清亮铃声）、`minimal`（极简微鸣）、`retro`（复古电子）与 `warm`（柔和弦音），本地合成为 PCM WAV 并通过 `client.playAudio` 跨端播放（Web 端提供 Web Audio API 降级），默认按成员 ID 确定性分配不同音效包。
- **听声辨人与防打扰策略**：
  - 支持在 **统一用我的音效方案** 与 **按工作区归属成员播报（听声辨人）** 之间切换，声音监听范围默认复用设备通知过滤器并支持单独覆写。
  - 默认采用 **当前前台工作区静音** 焦点策略（高危审批、计划审批与提问弹窗仍主动提醒）；子代理仅等待确认时发声；低优先级完成音带 `2s` 并发冷却。
- **7 步解析优先级**：设备静音/勿扰门禁 → 成员范围过滤 → 子代理降噪 → 工作区覆写（`team-collab.sound`）→ 焦点与冷却 → 多维任务规则表（项目/标签/Agent 角色/分支标题关键词/耗时）→ 长短任务耗时分级 → 成员单音覆写 → 成员音效包 → 按成员 ID 确定性默认包。
- **快捷入口**：
  - 侧边栏顶部提示音控制弹窗、命令中心快捷指令（一键静音、勿扰 30m / 1h、恢复提醒）。
  - 斜杠命令：`/sound`、`/sound mute`、`/sound unmute`、`/sound dnd 30m|1h|off`、`/sound ws mute|unmute|reset|<packId>`。
  - 工作区顶栏归属 Popover 与侧边栏行三点菜单支持一键静音当前工作区或指定专属音效包。

## 8. Team Bots（编排、运维、通知与熔断）

可在团队侧边栏（`team-collab-workspaces`）任务列表上方悬停展示个人或团队共享的 **Team Bots**。每个 Bot 在 `<PASEO_HOME>/plugin-data/team-collab/bots/` 拥有独立目录与受管 Agent，不会混入下方普通工作区任务列表。

- **动态 Bot Dock 与形象系统**：不设固定占位槽——未创建时显示单行模板引导条（**编排官** / **运维官** / **联络官** / 自定义）；支持 3 套原创 SVG 预设形象、底色、Emoji、Lucide 图标与本地图片上传（服务端魔数与 256KB 上限校验）。多节点场景下顶部 Dock 自动跨机聚合并以宿主机色点区分。
- **个人与团队作用域隔离**：
  - **个人 Bot（`personal`）**：仅创建者（`ownerMemberId`）可见并对话，用量归属该成员。
  - **团队 Bot（`team`）**：支持全宿主机或按 `teamSlug` 限定团队可见；共享主会话发言自动标注 `[from @memberId]`，修改配置与触发器仅限创建者与 `maintainerMemberIds`。
- **七层认知资产分界、双模记忆与 MCP 注册表**：
  - 将 Bot 配置拆分为七层正交资产（共享画像与 `USER.md` 局部补充、分层记忆、`SOUL.md`、`AGENTS.md`、私有技能与只读知识库）：

    | 层                                  | 存储                                                                                                                                          | 作用域             | 谁能改                                                                        | 自动优化                              | 存什么（正例）                                         | 反例（不放这里）                                     |
    | :---------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------- | :----------------- | :---------------------------------------------------------------------------- | :------------------------------------ | :----------------------------------------------------- | :--------------------------------------------------- |
    | 共享画像（成员/团队）               | `profiles/members/<id>.md`、`profiles/teams/<slug>.md`                                                                                        | 跨 Bot 共享        | 仅本人/团队成员在 UI 手动                                                     | 禁止提案                              | owner 身份、时区、语言、决策与协作偏好、交付基线       | Bot 人设、操作规程、会话事实                         |
    | `USER.md`（`user_override`）        | `<bot>/USER.md`                                                                                                                               | 单 Bot 私有        | 本人手动 + `bot_propose_evolution target='user_override'`                     | 支持                                  | 仅本 Bot 对共享画像的私有补充/覆写                     | 重复共享画像已有事实；Bot 自身规程                   |
    | `MEMORY.md`（+ `daily` / `topics`） | `<bot>/MEMORY.md`、`memory/*.md`                                                                                                              | 单 Bot             | 本人手动 + `bot_memory_write` 直写（免审批）                                  | 自动直写                              | 活跃上下文、项目快照、偏好去重合并、每日/专题日志      | 静态规则（升 soul/agents）；稳定参考（升 knowledge） |
    | `SOUL.md`（`soul`）                 | `<bot>/SOUL.md`                                                                                                                               | 单 Bot             | 手动 + `target='soul'`                                                        | 支持                                  | 角色身份、沟通风格、价值观、判断立场、红线             | 启动例程、工具清单、SOP、会话事实、owner 事实        |
    | `AGENTS.md`（`agents`）             | `<bot>/AGENTS.md`                                                                                                                             | 单 Bot             | 手动 + `target='agents'`                                                      | 支持                                  | 启动例程、协作/委派协议、工具约定、验证门禁、输出格式  | 人设、owner 事实、静态参考、单类任务 SOP             |
    | `private_skill`                     | `<bot>/skills/<id>/SKILL.md` + `references/*.md`                                                                                              | 单 Bot             | 手动 + `target='private_skill'`                                               | 支持                                  | 可复用多步 SOP / playbook                              | 一次性任务步骤；全局政策；静态事实                   |
    | `knowledge`                         | `knowledge/host/**/*.md`（兼容回退 `shared/`）、`knowledge/teams/<slug>/**/*.md`、`knowledge/members/<id>/**/*.md`、`<bot>/knowledge/**/*.md` | 四层只读参考作用域 | `host`（宿主机管理员）、`team`（团队成员）、`member`（本人）、`bot`（维护者） | 仅允许 `bot` 与个人 Bot `member` 提案 | 稳定只读参考：架构事实、运行手册、表结构/命令/路径速查 | 易变日志（`memory/`）；人设/规程                     |

  - **四层只读知识库作用域与 `shared ↔ host` 零迁移兼容**：
    - 在工作台「知识」Tab 按 `host` → `team`（按团队标识升序）→ `member` → `bot` 四组展示参考文档，并严格依据服务端下发的文档级 `canEdit` 与 `writableKnowledgeTargets` 控制新建目标、编辑、跨层移动（含冲突覆盖确认）与删除权限（`host` 写入受 `hostAdminMemberIds` 约束，不再由 Bot 级 `canEdit` 放大）。
    - 历史 `knowledge/shared/**/*.md` 无需启动迁移即可自动合并到 `host` 层只读回退；写入时原子落盘至 `knowledge/host/`（`0o600`）并仅清理同路径历史普通文件，API 永久将 `"shared"` 归一化为 `"host"`。
    - 个人 Bot 可在面板内勾选 `teamSlugs`（运行时动态取 `teamSlugs ∩ owner.teams` 交集），且仅允许向所属成员提交 `member` 或 `bot` 知识演进提案审批（禁止 Bot 向 `host`/`team` 提案，禁止团队 Bot 访问或提案 `member` 知识）。
  - 支持 `local` / `mcp`（外部 Memory MCP）/ `hybrid` 三种记忆模式；宿主机共享 MCP 模板的敏感密钥隔离存入 `secrets.json`（`botSecrets`），绝不明文下发给客户端。

- **一句话建 Bot（MVP）**：
  - 在新建 Bot 弹窗（仅创建模式）中，`SOUL.md` 上方提供「一句话描述这个 Bot」输入框与「生成 SOUL 与 AGENTS」按钮。点击后并发生成 `SOUL.md` 与 `AGENTS.md` 草稿，自动展开作业规程区并标注「AI 草稿」徽标；任一草稿生成失败时保留对应原内容并提示错误。该入口仅生成草稿，不自动创建，也不修改 provider/model、MCP 或 `USER.md`，原有逐项 `Agent 优化` 按钮保留不变。
- **跨层 AI 文本优化与定期进化（v4）**：
  - **跨层感知 AI 文本优化（`AgentTextAssist`）**：优化 `SOUL.md`、`AGENTS.md`、共享/局部画像（通过 `profileTarget` 区分共享画像与 `USER.md` 局部覆写 `bot_user_override`）、`knowledge/*.md`、`MEMORY.md`、`memory/*.md`、`SKILL.md` 及定时/事件提示词时，服务端自动注入关联认知层并按层防重复，保持各层职责正交。Bot 编辑器同步内置可折叠的「作业规程 (`AGENTS.md`)」及 AI 优化入口。
  - **定期复盘（v4）与 5 目标进化提案**：内置 `periodic-learning` 日程（v4）先按七步路由顺序分流（共享画像人写禁提案 -> `user_override` -> `MEMORY.md` / `memory/` -> `soul` -> `agents` -> `private_skill` -> `knowledge`），并对 `knowledge` 启用 3 条正向触发规则（同周期 >=2 次重复查证稳定事实、`bot_recent_work_digest` 稳定环境事实、`memory/daily|topics` 中被 >=2 次引用且 30 天未变的段落升级并在原处留指针）。受保护层通过 `bot_propose_evolution` 提交完整替换 Markdown 待人工确认（`user_override` 提案在工作台「设定 -> 画像」子 tab 审批）；服务端拦截空改动与重复待审提案，并硬拒 `scripts/` 与共享 `profiles/`。未修改的 v1/v2/v3 旧版默认学习模板会在守护进程启动与调度触发时自动升级（保留 `enabled` 与自定义提示词），也可在「记忆」面板点击「升级进化模板」一键升级；长提案支持「展开全文 / 收起」。
- **进化批复中心、冲突护栏与快照回滚**：
  - 新建 Bot 弹窗「记忆策略与 MCP」区块下提供「启用定时复盘学习（工作日 23:00，产出待审提案）」复选框，默认不勾选，勾选后在创建时自动挂载 `periodic-learning` 日程；修改已有 Bot 时不在弹窗内暴露该选项。
  - **三端入口与单 Bot / 全部 Bot 双视角互跳**：可通过以下三处进入 **进化批复中心**（`team-collab-bot-learning`）：
    1. **BotDock 顶栏与菜单**：BotDock 顶栏紧凑星标入口（带待审红点角标）或 `⋯` 菜单中的「进化待审」。
    2. **工作台设置与 Inspector**：工作台顶栏 `[⚙]` 按钮在有待审提案时亮起提示点；「记忆」与「设定」等 Inspector 面板展示待审横幅并提供「在进化中心查看」直达当前 Bot 视角，批复中心顶栏可一键切换 **全部 Bot** 跨主机聚合视图。
    3. **命令中心与收件箱**：命令中心搜索「学习提案 / learning」，或在 `InboxSheet` 进化区点击「查看全部」。
  - **批量分级护栏、行内编辑与基线冲突处理**：
    - **待审视图**：宽屏（`>= 820px`）采用去框化主从分栏（支持 Web 快捷键 `j/k` 切换、`Space` 勾选、`e` 编辑、`a` 同意、`r` 拒绝），窄屏切换为列表 → 详情下钻；支持按目标类型（`knowledge` / `private_skill` / `user_override` / `agents` / `soul`）、风险等级、基线状态（正常 / 有冲突 / 旧基线）、宿主机、Bot 与关键词过滤，并支持点击来源线程 / 来源任务直跳。
    - **批量分级护栏**：低风险 `knowledge` 提案支持跨 Bot「全选低风险」直接批量同意；一旦勾选包含中/高风险提案（`private_skill`、`user_override`、`agents`、`soul`），必须先逐条查看 Diff 并在高风险摘要弹窗二次确认（`confirmHighRisk: true`）。批量拒绝支持填写原因并幂等写入各自 Bot 的 `memory/anti-preferences.md`；「标为已过时（`superseded`）」可关闭待审提案而不改动磁盘文件。
    - **行内编辑与实时 Diff**：详情区支持切换「Diff 预览 / 编辑」直接微调 Markdown 并实时查看行级差异或恢复原文。
    - **基线冲突检测与手动合并**：`bot_propose_evolution` 落库时采集创建基线（历史旧行标为 `unverified`）。若目标文件在提案创建后被外部修改或删除，服务端拦截盲目单条/批量写入并标记为 `conflicted`；可在面板查看「磁盘最新文件内容」、进入「手动合并」（基于最新基线编辑并校验 `expectedCurrentSha256`）或「标为已过时」。Bot 侧仅提供只读 `bot_evolution_list` 查询自身提案状态与冲突标记，绝不暴露任何批复或回滚写工具。
  - **已批复历史筛选、快照一键回滚与 CAS 冲突降级**：
    - 顶栏支持在 **待审（Pending）** 与 **已批复历史（History）** 之间切换，接入 `evolution_list_history` 按状态（`accepted` / `rejected` / `superseded` / `rolled_back`）、宿主机、Bot、目标类型、风险等级、时间范围（全部时间 / 近 24 小时 / 近 7 天 / 近 30 天 / 自定义 `YYYY-MM-DD` 区间）及关键词筛选；详情页完整展示批复人、批复时间、`decisionNote`/拒绝原因、回滚审计信息、基线/快照摘要与来源线程/任务直跳。
    - **SQLite 快照一键回滚与 CAS 冲突降级**：单条/批量同意落盘前会在 SQLite 保存 `pre_apply_markdown`、`pre_apply_existed` 与 `applied_content_sha256`（未保存快照的历史记录明确不可回滚）。对 `status === "accepted"` 且具备快照的记录提供 **一键回滚** 与二次确认弹窗（明确告知将还原原文件或安全删除本次新建文件，并写入 `bot.evolution.rollback` 审计日志，支持可选备注）。若目标文件在落盘后曾被二次修改或删除，服务端拒绝静默覆盖并返回冲突详情，UI 降级展示目标路径、原因、落盘与当前磁盘 SHA-256/存在状态、磁盘现值正文及「落盘提案 → 当前磁盘」差异对比，引导人工去对应文件或配置页核对后取消（不提供强制覆盖按钮）。
- **Skills 挂载、内置工具组与外发 Webhook**：
  - 可一键勾选宿主机 `~/.agents/skills` / `~/.claude/skills` 等目录下的 `SKILL.md` 技能，或在 Bot 目录下的 `skills/<id>/SKILL.md` 编辑私有技能。
  - 按需开启 `orchestration`（工作区/Agent 列表、交接，以及前台任务派发：`bot_dispatch_agent` 在 `action="create"` 时强制传 `background: false`、支持 `labels` / `thinkingOptionId` / `systemPrompt`、自动写入不可覆盖的 `paseo.parent-agent-id` 并在 `endPluginDispatchCreate` 前落库防 `agent.create.after` 双建单，同时在 `agent.create.before` / `agent.open.before` 凭 `paseo.parent-agent-id` 或 `TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY` 阻止误自动挂载 `autoAttachToAgents="all"` 的 Bot；`action="send"` 发消息前先记录 `queued_behind_turn_id` 并在发送报错时立即标 `failed`，由 `agent.turn.before` 绑定 `turn_id`，每回合按 `turnId` 或 FIFO 仅结算 1 条，消除排队塌缩）、`ops`（实时分诊、用量/审计查询）、`notify`（站内定向推送 + 提示音联动 + **飞书加签 / 钉钉 / 企微 / Slack / 通用 JSON** 外发 Webhook）。
  - **可观测与审计工具（`ops` 组）**：
    - `bot_usage_turns`：按时间窗口、Bot 作用域（`personal` 仅看 `ownerMemberId`；项目白名单模式下 `workspaces.list` 不可用时 fail-closed，可用时涵盖至多 200 个允许工作区及自身 `bot:<id>`）、`minCostUsd` 与 `failedOnly` 只读过滤 `turn_events`，按 `cost_usd` 降序返回明细（含 `toolCallCount`、`cachedInputTokens`、`nudgeKind`）并附带不受 `limit`（上限 200）截断的过滤总数 `total`。
    - `bot_usage_summary`：支持 `groupBy`（`"member"` / `"bot"` / `"model"`），其中 `"bot"` 按 `bot:<id>` 前缀汇总 `byBot` 并将非 Bot 工作区归入 `"non-bot"`；日期窗口使用本地日历日期与 `UsageLedger` 对齐，项目白名单不可核验时 fail-closed，合并至多 200 个允许工作区及自身 `bot:<id>`。
    - `bot_audit_recent` 与 `bot_recent_work_digest`：查询上限均提升至 `500`；`bot_audit_recent` 在 SQL 层施加 `personal` 与项目白名单过滤（返回准确 `totalCount`、`hasMore`、`countsByRisk`、`truncated`，`workspaces.list` 不可用时 fail-closed）；`bot_recent_work_digest` 返回 `counts.turnsInWindow`、`counts.permissionEventsInWindow`、`truncated`、全量 `correctionsAndFailures`（上限 `maxItems`）以及各最多 15 条的 `recentHighlights` 和 `permissionPatterns`，源行含 `turn_id` 时带出 `turnId`。
- **三通道触发、`/bot` 与护栏熔断**：
  - 在任意工作区通过 `/bot [list | <名称或 ID> [消息]]` 或命令中心（`team-collab-open-bots`）直达或唤醒 Bot。
  - 通过 `bot_manage_schedule` 配置固定间隔/Cron 定时巡检（含静默时段 `HH:MM`、专属线程轮转 `threadRotation`：`"none"` 默认复用同一专属线程、`"per_run"` 每次运行新建独立 `kind: "schedule"` 短线程、`"daily"` 按 `schedule.timezone` 日历日每日复用并跨天新建；当 `threadMode: "primary"` 时忽略轮转，以及可选 IANA `timezone`，如 `"Asia/Shanghai"`；`bot_manage_schedule` 与 `createBot`/`updateBot` RPC 均用 `Intl.DateTimeFormat` 校验合法性，传 `null` 可清空回宿主机默认时区）。静默时段判定与同分钟 Cron 去重均按 `schedule.timezone` 墙钟计算（避免 DST 回拨重叠小时重复触发）；`list` 与 `upsert` 均返回 `effectiveTimezone` 与带偏移的 ISO 8601 `nextRunAt`（`cron` 复用缓存格式化器并按字段跳步扫描最多 366 天，支持月级 Cron 与 DST 切换周；`interval` 为 `lastTriggerAt + intervalMinutes`，未触发过为 `null`）。
  - **定时运行结算通知**：在 Triggers 定时任务面板（切换 Bot 时自动重置编辑草稿）或通过 `bot_manage_schedule` 选择通知成员（`notifyMemberIds`，最多 20 名已启用成员；个人 Bot 仅限通知所有者）与级别（`info` / `warning` / `urgent`）。仅定时触发（`source: "schedule"`）在进入终态（`completed` / `failed` / `needs_input` / `canceled`）后，复用 `BotNotifier.notifyTeammates()` 站内原生通知与声音告警通道发送通知（不触发外发 Webhook），按 `runId` 去重并保留线程引用；手动运行与 `waiting_permission` 状态不发通知。
  - **专属线程 fail-closed 策略**：`threadMode: "dedicated"` 的定时任务、事件订阅及无日程的临时定期学习触发在创建专属线程失败（或意外返回主线程）时不再回落主线程，而是中止本次执行、记录 `failed` 运行并向 Bot 所有者发送一条 `warning` 站内告警（告警失败不影响主流程）。历史 SQLite 中的 `delivery: "primary_fallback"` 记录保持只读兼容，Recent Runs 与 `InboxSheet` 仍显示 **回落主线程** 徽标（`bots.deliveryPrimaryFallback`）及脱敏原因提示。

    ![定时任务通知成员、通知级别配置与专属线程回落主线程徽标示意](../assets/screenshots/bots-schedule-triggers.png)

  - 可订阅插件事件（`handoff.*`、`triage.live_issue`、`turn.failed`、`turn.pr_created`、`budget.alert`），支持 `threadMode: "dedicated" | "primary"`（默认 `"dedicated"`，路由到确定性 `thr_evt_` 独立事件话题，可在 Triggers 面板按订阅切换）。`eventCooldownSec` 按事件实体独立去重（`bots.sqlite` `v12` 保留 `cooldown_key` 列，不改动 `triggerId` 以免 Bot Graph 分裂节点；键优先级为 `entityKey` → `turn.pr_created` 规范化 `pr:<host>:<owner/repo>#<N>` → `workspaceId` → `agentId` → `memberId` → `projectKey` → 订阅级兜底，超 200 字符按 `:sha256:` 压缩），并内置防递归护栏。`tick()` 刷新缓冲事件时仅将目标 `threadId` 加入 `wokenThreadIds`，不阻塞同 Bot 其他空闲线程的闲置对账。`turn.pr_created` **仅**在非失败回合内出现成功的 PR/MR 创建工具调用（`gh pr create`、`gt pr|pulls create`、`tea pr|pulls create`、`glab mr create`、显式 `POST` 创建 API 或 MCP 创建工具），且输出解析为与当前工作区 Git remote（已知时）匹配的非占位规范化 Web/API URL（Gitea、GitHub/GHE、GitLab）时才会触发，并通过 `bot_emitted_pr_events`（90 天保留）跨重启幂等去重；正文或 `git log` 提及的历史 PR、`git push`、`pr view|edit|list|merge` 与 remote 不匹配均不触发（`prUrl` 仍保留用于展示/交接/用量台账兼容）。
  - 支持项目作用域白名单（`allowedProjectKeys`）、写工具策略（`confirm` 需人工确认 / `auto`）、日费用上限与每小时自动唤醒上限，超限自动熔断并在工作台提供一键 **恢复运行**。派发回调（`dispatch:*`）与 `maxAutoRunsPerHour` 熔断解耦，不再消耗或触发小时上限，但仍严格受 `pausedByGuardrail` 与 `dailyBudgetUsd` 约束。

- **Harness Curator 种子模板（`server/bot-templates/harness-curator/`）**：
  - 启用周级 Harness 评测与提案闭环时，在 `BotDock` 新建团队 Bot（开启 `orchestration`、`ops`、`notify` 工具组；跨 Bot 巡检可保持 `allowedProjectKeys: []`），将 `server/bot-templates/harness-curator/` 下的 `SOUL.md`、`AGENTS.md` 与 `skills/`（含 `trace-diagnosis`、`harness-propose`、`regression-eval` 36 题回归集与 checkers、`pareto-select`）复制到 `<PASEO_HOME>/plugin-data/team-collab/bots/<botId>/`，再通过 `bot_manage_schedule` 配置每周定时巡检即可。每次周级运行会把结论记入 `memory/topics/harness-ledger.md`，并向 Bot owner 推送一条摘要通知（含提案 ID），无需逐个翻看运行会话。
- **手动切换 Primary、结构化任务清单（`Tasks` Tab）与协同拓扑图（`team-collab-bot-graph`）**：
  - **手动切换 Primary 与路由边界**：任意活跃话题（`human`、`schedule`、`delegation`）均可在 `ThreadPicker` 行级 `⋯` 菜单或工作台顶栏 `⋯` 菜单中手动**设为 Primary** 或**取消 Primary**（个人 Bot 仅创建者、团队 Bot 仅创建者与 `maintainerMemberIds` 可操作）。切换时同 Bot 下原子替换旧 Primary 并保持唯一索引约束（`idx_bot_threads_single_primary`）；已归档或已删除话题禁止设为 Primary；取消、归档或删除当前 Primary 后允许 Bot 长期保持 0 个 Primary（不再强补其他话题）。打开 Bot 默认按 `显式 threadId → lastThreadByBot → Primary 线程 → 紧急 → 首个活跃` 顺序进入（设为或取消 Primary 后同步更新 `lastThreadByBot`）。未指定 `threadId` 的人类入站消息优先路由到 Primary（无 Primary 时复用最近活跃 `human` 话题或新建非 Primary 话题），而配置为 `threadMode: "primary"` 的定时/事件触发器在无 Primary 时显式报错跳过；在途多 Bot 委派与 `bot_dispatch_agent` 派发任务严格按原 `threadId` 回传，不会因 Primary 切换而串台。团队 Bot 私有话题升为 Primary 后，下一次 `bot_memory_*` 工具调用立即按共享话题隔离私有记忆。
  - **委派线程隔离（`threadMode` 与 `taskId`）**：`team_bot_delegate` 支持 `threadMode?: "auto" | "reuse_caller" | "per_task" | "new_thread"`（默认 `"auto"`）以及 `trackTask?: boolean`（默认 `true`）。纯通知、状态确认或批量关单指令传 `trackTask: false`，跳过目标包装单与调用方 `delegation_caller_backfill` 单创建（禁与 `taskId`/`parentTaskId` 或 `threadMode: "per_task"` 混用，`auto` 落为 `reuse_caller`，使用 `del_nt_*` 前缀且不计入 **未挂载的历史委派**）。人类开发 Agent 未传 `taskId` 时维持 `reuse_caller`（`thr_del_<hash(bot:caller)>`），保证多轮评审连贯；显式传入 `taskId` 以及 Bot→Bot 委派默认走 `per_task`（`thr_del_tsk_<hash(bot:task)>`），允许上游 Bot 并行派发多件独立任务给同一目标 Bot 且不再互相撞 `bot_busy`，追问或返工时带回 `[Bot Result]` 中的 `Task ID` 即可回到原专属线程。`new_thread` 强制新建随机 `thr_del_<12hex>` 线程，且 `reuse_caller` 不会误匹配 `thr_del_tsk_*` 或 `new_thread` 线程。服务端已移除标题兜底匹配，避免不同调用方的同名 Plan Gate 或委派串台；`thr_del_tsk_*` 复用 `botThreadTaskAutoArchiveHours` / `guardrails.taskAutoArchiveHours` 冷却配置（默认 **24 小时**，`0` 关闭）进行 `auto_stale` 归档（受关联任务闭环、置顶与运行态护栏保护）与自动复活（若底层 Paseo Agent 已删除或已归档则跳过复活并另建替代线程）。当被委派 Bot 派出 `bot_dispatch_agent` Worker（`notifyOnComplete: true`）或存在活跃原生 `create_agent` 子节点（经 `bot_task_links`、`parentAgentId` 与实时 `waitingOn` 探测，排除运行中 `bot_dispatches`）时，终态 `[Bot Result]` 会延迟到活跃 Worker、原生子节点（若等待审批则父委派切为 `waiting_permission`）、待消费唤醒与子委派全部结束后一次性回传（无任何活跃对象且停滞 45 分钟判 `failed`，挂起过的原生子节点若异常关闭/失败/丢失则在 15s 宽限期后收敛为 `failed`，有存活长任务达到 2 小时上限则以 `completed` + `TIMEOUT: still in progress` 结单，配套按 `dispatchId` 精确恢复的重启 sweep 与瞬态失败 `30s/60s/180s/600s` 最多 5 次退避重试）。委派正常 `completed`（排除 2h 超时、`revise`/`escalate_to_user` 裁决及存在活跃委派/子任务/派发/运行态执行链接或 `liveMap` 不可用等情况）时，会自动把 `auto_create_source='delegation'` 且仍为 `in_progress` 的包装单置为 `done`（先于 `[Bot Result]` 回调与里程碑戳记执行，避免重复发 `[Bot Task Update]`），并将结果摘要中合法的 GitHub/Gitea PR URL 幂等写入目标单；若未终结的 `callerTaskId` 缺少该 PR，同步返回与异步 `[Bot Result]` 回调都会附带 1 行 `bot_task_update` 提醒。委派完结后，关联任务跃迁至 `waiting`、`blocked` 或 `done` 会按状态去重回传 `[Bot Task Update]`（`bots.sqlite` 幂等升级至 `v12`，补齐 `bot_trigger_runs.cooldown_key` 列、`idx_bot_dispatches_running` 索引与 `bot_emitted_pr_events` 跨重启幂等表及 `idx_bot_emitted_pr_events_created_at` 索引）。即使当前无活跃委派，`sweepActiveDelegations` 与 `BotScheduler.tick()`（同 tick 去重）也会扫尾全表孤儿 `running` `bot_dispatches`，兼容 >=6 位唯一短 ID 前缀；目标已关闭/缺失且源线程已归档、缺失、属于已结案委派或 `notifyOnComplete=false` 时静默收敛（不向 Primary 跨路由、不记 `failed` trigger run），`refresh()` 临时异常则跳过不误杀或丢唤醒。宿主机空闲回收/关闭（`agent.close.after`）仅清理内存态，不会取消在途委派（回调可自动拉起已关闭的调用方，且 `closed` / `not live` 投递错误按瞬态重试）；仅 `agent.archive.after` 归档才会取消委派。派发前还会检查目标 Agent 的实时运行状态，若正在运行或等待任务则返回 `bot_busy`（`reason: "agent_running"`）且不入队；同时通过内存态回合归属绑定，避免旧回合结束时误结算刚创建的委派。
  - **Bot Task List（`Tasks` 侧栏、三层收/发视图与三段式进展）**：工作台右侧抽屉仅展示 `Tasks`（顶条仅留 `Tasks (N)`、`单开` 与 `×`）。从线程上下文打开 `Tasks` 侧栏时默认展示「仅当前线程」，并支持顶部一键切换「全部线程」（跨线程 `focusedTaskId` 深链跳转会自动切到「全部线程」以免目标任务被隐藏）；面板采用去框化的浅底色差、细分隔线与左侧状态指示条区分层级与展开态。Bot 全部设置统一收口至顶栏 `[⚙]` 打开的页内全宽 6 分区视图，依次为 `常规` / `设定` / `知识` / `记忆` / `能力` / `运行`（兼容旧参数 `edit`/`settings`/`soul`/`agents`/`profile`/`blueprint`/`evolution`/`proposals`/`mcp`/`skills`/`triggers` 直达对应分区）。
    - **三层收/发主轴**：支持在 **我收到的**（按所属线程分组，组头标注触发源「用户 / 委派 / 定时 / 自动事件」与线程运行态，点击进入对应线程）与 **我派出的**（按根任务分组，聚合 Bot 委派、Agent 派发与交还；另设可折叠的 **未挂载的历史委派** 分组，Class O2 条目提供 **挂载到根任务**）之间切换。卡片展示一等 `executorKind` 主徽标（`本 Bot 自办` / `派给 Bot` / `派给 Agent` / `已交还`）及混合次级 chip（如 `+Agent`）、业务/运行双色状态、深度上限 `2/2` 徽标、委派调用次数、重开次数与关联线程 chips，支持跨 Bot **查看发起 Bot / 查看目标 Bot** 跳转；展开后展示 `bot_delegations` 调用明细（`第 #1..N 次调用`、裁决、耗时与回调状态）及 `bot_task_events` 重开历史。
    - **三段式进展（实时派生、无物化计数列）**：**自身进展**（`acceptanceCriteria` 升级为 `{ id, text, done, doneAt, doneBy }` 对象数组并兼容旧字符串，配合 `progress_note` 进度备注时间线）、**下级进展**（双泳道 `任务 x/y · 执行 a/b`，`cancelled` 排除出分母并以「已取消 n」单独展示，不合并为单一百分比；`blockedReasons` 按权限 fail-closed 脱敏）、**完成项**（读取期合并 `bot_task_deliverables`、已完成 `bot_delegations` 与去重 `openspec_ref` 三源，重开前条目自动标注 **上次交付**）。下级全部完成且 `done > 0` 时父任务不自动置 `done`，转为中性 **待汇总**（`subtree_finished_unconfirmed`）状态等待确认。
    - **线程默认收口与 `bots.sqlite` `v13` 回填**：`bot_task_list` 在线程上下文内默认 `scope="thread"`（沿线程任务树展开，深度上限 `6`、`MAX_VISITED = 2000`，团队 Bot 按成员视角取交集裁剪；传 `scope="mine"` / `"related"` 查看更广范围）。`bots.sqlite` 幂等迁移至 `v13`，新增 `bot_delegations.caller_thread_id` / `caller_task_id`、5 个查询索引及保守幂等启动回填（Class O2 仅在唯一活跃候选时自动挂载，歧义 O2 与 Class O1 留在 **未挂载的历史委派**）。新委派经 4 步确定性消歧（显式 `parentTaskId`/`taskId` → 30 分钟 TTL 回合变更映射 → 线程唯一活跃任务 → 自动补建 `delegation_caller_backfill`），在实时 `bot_busy` 守卫放行后执行 60 秒去重与终态重开，并在已结案委派线程与 `parentTaskId` 跨 Bot 祖先链双端强制执行 `MAX_BOT_DELEGATION_DEPTH = 2`。
    - **自动补建、复用、漂移告警与无人值守护栏**：单轮简单问答不建单；多步需求或调用 `bot_dispatch_agent`、`bot_handoff_workspace`、`team_bot_delegate` 及受管 Bot 调起原生子 Agent（`agent.create.after`）未传 `taskId` 时自动补建并同步渲染线程单行卡片（`BotTaskTimelineCard`）。`agent.create.before` 透传校验合法的 `labels["team-collab.task-id"]` 到 `metadata`，`agent.create.after` 缺失时非阻塞回退读取 `labels`；未传显式 `task-id` 时按 **A（父 Agent 的 link / dispatch / 运行中 delegation）→ B（非 `bot:` 工作区活跃任务，只读复审/子代理支持多任务优选）→ C（父线程直接关联活跃任务，主线程按工作区链接隔离）** 顺序复用活跃父任务，仅在无匹配时兜底自动补建；显式无效或越权 ID 绝不回落猜绑。另内置两项低频零 LLM 唤醒对账（均在启动后 2 分钟暖机并带独立 `inFlight` 锁）：每 30 分钟一次通过 `gh`/`gt` fail-closed 探测 `waiting` PR 交付任务，全 PR 已 `merged` 且无活跃子任务/执行时自动置 `done`，并沿 `parentTaskId` 给仍处于 `waiting` 且缺 PR 交付物的祖先单写入系统/审计事件提醒（不自动关闭祖先单）；每 15 分钟一次扫描 `completed_at` 超过 1 小时、仍为 `in_progress` 的 `auto_create_source='delegation'` 孤儿包装单，在 `liveMap` 可用、Bot Agent 不活跃且通过全部守卫与 TOCTOU 复查后自动收敛为 `done`。`bot_task_update` 将任务设为 `waiting` 且自身缺合法 PR 交付物时，若 `blockedReason`/`summary`/`progressNote` 或直系子任务中含 GitHub/Gitea PR URL，会返回 `prLinkHint` 提示挂载。`bot_dispatch_agent` 复用目标 Agent 上同 Bot 的活跃任务。业务态与执行态分离：仅 `failed`/`aborted`/`canceled` 触发红色 `needs_review`（`execution_failed_or_closed`），干净结束的 `closed`/`archived` 显示中性 `pending_confirm`（`execution_finished_unconfirmed`），子任务全部完成显示中性 **待汇总**（`subtree_finished_unconfirmed`），阻塞权限亮红提示（`BotInboxSheet` 仅拉 `needs_review`）。空闲对账（默认 `taskReconcileGraceMinutes: 10`，`0` 关闭）按目标线程独立判忙、每 Bot 每 tick 最多提醒 3 个空闲线程且不回落主线程。子 Agent 经过 `guardrails.unattendedChildModeGuard`（默认 `"coerce"`）；任务进入 `done`/`cancelled` 时检测残留子 Agent 并安全级联收口同 Bot 的 `autoCreated` 子孙任务。人工可在面板新建、编辑（保留 checklist 勾选态）、记录进展备注、转派、结单或一键 **立即派给 Bot 执行**。
    - **独立全屏任务总览页（`team-collab-bot-tasks`）**：可从工作台 `Tasks` Tab 的 **单开** 按钮（桌面抽屉顶栏或移动端 Tasks 工具栏）、`BotDock` 顶栏与菜单、顶栏 `TasksHeaderPopover`（「全部任务」按钮）或命令中心（`team-collab-open-bot-tasks`，默认「全部 Bot」）打开。桌面宽屏（`>= 820px`）采用左右双栏独立滚动，窄屏/移动端切换为列表 → 详情钻取（返回时保留筛选与搜索词），完整保留代理决策摘要、确认/改判、三段式进展、所属 Bot 徽标与只读 Bot 权限隔离。
  - **多根任务推进图与线程一等全局拓扑（`team-collab-bot-graph`）**：可从 `BotDock`、Bot `Tasks` 工具栏、`team-usage` 顶栏或命令中心（`team-collab-open-bot-graph`）打开，**默认进入「任务推进图」**（除非显式传 `tab=topology`）；顶栏 `TasksHeaderPopover` 维持仅聚合「需人工介入 / 漂移告警」，不展示全量任务列表。
    - **任务推进图（默认 Tab，多根同屏）**：支持同时选择最多 **6 个根需求**（首次默认自动选中最近活跃的 `<= 3` 个根，按宿主机持久化于 `botGraphLastRootTaskIdsByHost`，跨根跳入满 6 个时按 LRU 替换）。多根按块垂直堆叠并独立计算 Kahn 分层与 Bot 泳道/任务树，绘制跨根 `depends_on` 依赖连线，超 180 节点截断已完成叶节点并提示数量；卡片标题下展示双段/清单进度条、`executorKind`、调用次数、重开次数、`待汇总` 与深度上限 `2/2` 徽标及精简线程 pill（推进图内不渲染独立 Thread 节点），详情抽屉固定分为 **自身进展 / 下级进展 / 完成项** 三段。
    - **全局协同拓扑图（4 段因果布局）**：呈现 `触发源与成员 → Team Bots（内嵌一等 Thread 节点）→ Bot 任务 → 派出对象（工作区、Agent 与已交还成员/团队卡片）`，将协作边拆分为 **9 种语义边**（`member_thread`、`trigger_thread`、`thread_task`、`delegation`、`cross_bot_task`、`task_event`、`agent_dispatch`、`workspace_link`、`handoff`）并标注 `layer: "active" | "history_30d"`。工具栏支持按链路过滤（`全部链路`、`Bot 委派`、`跨 Bot 任务`、`派给 Agent`、`已交还`、`触发线程`、`任务事件`）。`botGraphShowHistory30d` 默认改为 **`false`**，当活跃边为空且存在隐藏历史边时显示可点击提示 `已隐藏 N 条 30 天历史连线`。支持多根 `focusRootTaskIds` 展开与其余节点置灰、根 chip 与推进图共享同一 `progress` 口径、超过密度阈值（`3 线程/Bot、24 线程、3 任务/线程、40 任务、120 边`）自动折叠为 Bot 聚合视图、工作区 `+N 已归档` 折叠与抽屉内原地权限审批。全链路按 `canMemberViewBot` fail-closed 过滤，绝不从 `allowedDelegateBotIds` 生成静态连线。
    - **协作指挥台 v3 三视图（生态图 / 分层图 / 三层数字办公室）**：支持在 **生态图**（默认星系圆簇、按状态/按项目双分组、4 象限卫星代理、连线数字说明与遵循 `prefers-reduced-motion` 的 `动态: 开/关`）、**分层图**（对齐台账矩阵、正交连线与四色堆叠进度条）以及 **数字办公室**（1F 指挥层与仅收纳 `hidden: true` 助手的历史归档墙、2F 项目组房间与仅展示脱敏聚合忙闲的磨砂「闭门办公」、3F 三列项目岛与拟人化矢量小员工动画工位及悬停/聚焦提示）之间切换。三视图共享右侧常驻任务清单（主任务/子任务进度、验收/关闭/转派）与阻塞反馈派发抽屉（成功后左下角弹出 Toast）。词表统一为 `阻塞` / `待回复` / `待验收` / `进行中` / `已停稳` / `空闲`（`#218` 审批拆分与 `待你回复` 既定键位保留不变）。
  - **任务与人类线程生命周期联动**：关联了至少 1 个任务（`sourceThreadId` 或 `kind: "thread"` 链接）的 `human` 线程会持续追踪直接任务及全部后代子任务（沿 `parentTaskId` 防环展开，深度上限 `6`；零任务线程永不自动归档）。当全部任务进入终态（`done` / `cancelled`）后，`ThreadPicker` 显示进度/可收尾标记，工作台顶栏展示关联任务标签条（最多 4 条 + `+N`）及**可收尾**倒计时条，并提供「立即归档」与「钉选保留」按钮。**Primary 主线程**与**已钉选线程**永久豁免自动归档。默认静默 **24 小时**后（起算点为 `max(任务树最后终态或更新时间, 线程 lastActivityAt)`；宿主机全局 `botThreadTaskAutoArchiveHours` 与 Bot 级 Guardrails `taskAutoArchiveHours` 均可调整或设为 `0` 关闭，同一冷却配置也作用于无活跃任务的已结算 `delegation` 线程 `auto_stale` 软归档），15 分钟节流的 Sweep 会将其**软归档**为 `"tasks_completed"`（移出活跃列表但保留底层 Paseo Agent）。命中任一 6 类护栏（`running`、`waitingOn > 0`、`pendingPermissions > 0`、`requiresAttention`、在途委派/派发、`asks_user`）时自动暂停倒计时与归档。反向自动恢复规则：用户续发消息或显式绑定/创建/派发活跃任务可恢复 `"tasks_completed"` 与 `"user"` 归档线程；关联任务重开或新增活跃后代子任务仅自动恢复 `"tasks_completed"`（不擅自弹回手动 `"user"` 归档线程）；`"paseo_archived"` 永不恢复。任务创建/编辑与卡片菜单支持手动关联、改绑或显式解绑（`sourceThreadId: null`）同 Bot 线程，任务卡片同步展示关联线程标题、类型与生命周期状态，跨 Bot 私有信息严格 fail-closed 过滤。**升级说明**：`bots.sqlite` 会幂等升级到 `v9`（兼容 `v7` 与 PR #43 `v8`，补齐 PR #43 的 3 个对账/终态列及部分索引 `idx_bot_threads_human_auto_archive`）；升级后首次 Sweep 会将历史已完结超过 24h 的非主线程未钉选 `human` 线程软归档为 `"tasks_completed"`，随时可恢复，也可提前将 `botThreadTaskAutoArchiveHours` 设为 `0` 关闭。
  - **工作台状态记忆**：设备偏好 `sidebar-device-prefs` 自动记住每个 Bot 上次活跃话题、未发送草稿（LRU-50）、Inspector Tab、桌面分栏宽度、`botGraphShowHistory30d`、`showTasksHeaderButton` 与 `botWorkbenchUi.showHiddenBots` 开关。
  - **移动端紧凑工作台与桌面顶栏收口**：窄屏下宿主顶栏动态显示 Bot 名称（各入口透传并缓存）；插件顶部收敛为单行 `44pt` 控制栏（左侧 `24pt` 头像弹窗、中间话题选择器、右侧常显 `[+]` 与纯线程操作 `[⋯]` 菜单）；主分段收敛为 `对话` / `任务 (N)` + 右侧 `[⚙]`（待审演化提案亮提示点，点击进入响应式 6 分区设置视图）；聊天页顶部最多显示 `1` 条 `<= 34pt` 上下文提示条（阻断告警 > 可收尾 > 进行中关联任务 > 可关闭的次级描边模型漂移，被占位或权限模式漂移改在 `[⋯]` 亮红点）。原生端对话页弹起软键盘时自动隐藏 Tab 栏与提示条，收起后恢复。桌面顶栏依次保留话题选择器、预算胶囊（直达「运行」分区）、`[⚙]`（唯一设置入口）、`Tasks (N)` 侧栏开关与纯线程 `[⋯]` 菜单。
  - **隐藏 Bot（后台运行）**：在 Bot 编辑器中开启 **后台运行（隐藏）**（个人主 Bot 禁用此项），可将巡检/审计类 Bot 从前台对话入口（顶部 `BotDock`、输入框 `+ Bot`、`/bot`）隐藏。`hidden` 仅影响前台展示：定时任务、事件订阅、委派调用（`team_bot_list` 透出 `hidden: true`）、收件箱告警、进化提案、任务统计及已挂载面板 `AgentBotsPanel` 全部照常运行。可在 `BotDock` 菜单开启 **显示隐藏 Bot**（持久化至设备偏好 `botWorkbenchUi.showHiddenBots`），在尾部可折叠 **后台 Bot** 分组查看与打开，或在拓扑图（带「后台」角标）和工作台顶部横幅点击 **在前台显示** 恢复。
  - **Hub 蓝图同步与推回 Hub PR**：在工作台「设定」Tab 顶部，已绑定 Bot 展示 Hub 蓝图卡片（`独立模式` / `已脱离` / `已绑定`、短摘要、不显示凭据），支持只读「预览差异」（`304` 强制刷新、`SOUL.md` / `AGENTS.md` 三方合并、冲突横幅与标记校验、两步确认「应用合并」、「重新预览」）以及保留本地文件的「脱离 Hub」确认弹窗。在「能力」与「知识」Tab 中，已采纳的 `private_skill` 与合法 `.md` `knowledge` 提案提供「推回 Hub PR」（仅建 PR），含 `scripts/` 勾选确认及 PR 链接、`staged_hub_local`、脱敏 `422` / `409` / 本地预检诊断展示。
  - **内存态 Hub 短期 Lease（`HubLeaseBroker`）**：在 `agent.open.before` 阶段，已绑定且需要 Hub `knowledge` / `memory` 作用域的 Bot 仅在内存申请短期令牌（绝不落盘、不写 SQLite、不进日志、`env` 或 `appendSystemPrompt`，且禁止申请 `hub_control`）。活跃令牌仅克隆注入到与绑定 `hubUrl` 同源的 Hub HTTP/SSE MCP `Authorization: Bearer <token>` 头（不触碰第三方或 `stdio` MCP）；绑定 URL 或 `envId` 不匹配时立即中止且不外发宿主机凭据。处于 `standalone`（无凭据）、`cluster_mode_required`、`pending_approval`（后台非阻塞轮询供下回合自动生效）、`denied`、`expired`、`offline` 或 `error` 等降级态时，本地工具与提示词保持可用，仅在允许提示词时追加一行脱敏 `[Hub Lease Status]` 说明。
  - 当前会话的模型与权限切换直接使用内嵌原生 `<AgentChat>` 控件，Bot 默认配置在顶栏模型徽标或 Inspector 中调整，并可通过 `⋯` 菜单一键跳转原生 Agent 会话（`+ Bot` 挂载仅用于人类 Agent 会话）。
  - **双端响应式进展卡片与 App 内 Markdown 查看器（`bot_report_progress`）**：Bot 调用 `bot_report_progress` 后，服务端经 `redactSecrets` 脱敏并将不超过 `128KB` 的报告以 `0700`/`0600` 权限原子写入 `<botDir>/reports/progress-<key>.md` 及 `progress-latest.md`，同时向当前时间线发射 `team-collab-progress-report` v1 卡片。窄屏（`< 600px`）渲染单行截断紧凑卡片与琥珀色待拍板徽章（零宽表、零横滚）；宽屏（`>= 600px`）渲染 5 列卡片表（PR 链接仅放行 `http(s)`，支持直达任务板）。点击 **查看 .md 详情** 经 `team_collab.bots.progress_report_read.request`（`workspace.read`、`canMemberViewBot` fail-closed 鉴权、文件名白名单及符号链接/`realpath` 校验）在 App 内直接阅读脱敏 Markdown，PC 端支持一键复制本机路径。

## 9. 模型路由策略与派发护栏

动态模型路由在不增加 SQLite DDL、且 `teamCollabSettings` 保持 `version: 1` 的前提下，按三层配置决定派发子代理的 provider、model、思考档位与运行守卫。开源内置预设**不含任何具体厂商模型名**，默认 `providerConcurrencyLimits` 为 `{}`；空白宿主机在热路径自动基于实时 `paseo.providers.snapshot()` 与 `models.dev` 元数据合成冷启动推荐模型池与档位有序队列，不改写持久化配置。

### 9.1 三层配置与设置页三区块

| 层级         | 配置位置                          | 作用与行为                                                                                                                                                                                                                           |
| :----------- | :-------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **宿主机层** | `teamCollabSettings.modelRouting` | 总开关（`enabled`、`allowHeterogeneousDegradation`、`autoRolloverPrimaryThreads`）、一模多档 `catalog`、档位有序队列 `tierModels`、8 阶段 `presets`、`triggerRules`、`circuitBreaker`、`escalation` 与 `providerConcurrencyLimits`。 |
| **Bot 层**   | `BotDefinition.routingPolicy`     | 单 Bot 的 `defaultPresetId`、三态策略（`escalationEnabled`、`allowCrossProviderRelay`、`autoRolloverPrimaryThreads`）与 `presetOverrides`（传 `null` 可显式清除）。                                                                  |
| **仓库层**   | `<repo>/.paseo/team-collab.json`  | 只读仓库配置（`highRiskPaths`、`reviewGateMode`、`docsFocus`），按 `cwd + mtimeMs` 缓存（上限 200 条；缺失或损坏时静默返回 `null`）。                                                                                                |

可在 **Settings → Plugins → Team Collab & Bots → 模型路由与派发护栏** 展开宿主机配置卡（默认折叠），在 Web / Desktop / Mobile 端分为三个响应式区块：

1. **顶部实时路由试算预览条**：普通文档流卡片（禁用 `position: sticky`），支持切换阶段、风险（`low`/`normal`/`high`）、触发源与可选产出方模型（切到异构 `review` 时高亮提示）。草稿或条件变更后 `250ms` 防抖调用只读 `team_collab.model_routing.preview.request`（带单调递增序号防乱序），展示选中模型、思考档位、实时并发槽位（`active/soft/hard`）、可审计 `reason` 标签与可折叠 `CandidateTraceEntry[]` 过滤轨迹明细。
2. **动态宿主模型池管理**：提供显式 **重新探测**（仅点击时调用 `pool.inspect({ refresh: true })`，不自动外网刷新）、**应用推荐分组**（默认保留 `manual` 手动条目不覆盖，并支持显式确认重建）、**手动添加模型**、按 provider / 搜索词 / 仅看已启用筛选、5 档位多选标签（同步写入 `tiers`、兼容 `tier` 与 `tierModels`）、折叠高级参数（`family`、默认 `thinkingOptionId`、`caps`、`softConcurrencyLimit`/`hardConcurrencyLimit` 且保存前校验 `soft <= hard`、`excludePresets` 排除阶段）以及底部的 `providerConcurrencyLimits` 供应商级并发硬上限折叠卡。
3. **档位队列与 8 阶段预设编排**：支持在 **阶段策略** 与 **档位队列** 间切换。档位队列支持 `fast..max` 上移/下移排序、从模型池加入与移除；阶段策略覆盖 8 个内置阶段与自定义阶段，支持 `loadBalanceMode`、池内有序模型选择、思考档位选择、回退链选择、执行标志、`requiredCaps`、`firstByteTimeoutSec` 与 `maxToolCalls`，下方保留全局开关、触发规则、熔断与自动升档配置。

![宿主机动态模型路由配置卡展开视图：含顶部实时试算条、动态模型池、档位队列与 8 阶段预设编辑、触发规则、熔断与自动升档参数](../assets/screenshots/model-routing-settings.png)

### 9.2 内置 8 个阶段预设与 Decision 1B 默认负载策略

预设匹配优先级为：`显式 profile > triggerSource > bot.routingPolicy.defaultPresetId > impl`。在 `manual` / `delegation` 线程且 `hop === 0`、Bot 未设置 `routingPolicy.defaultPresetId` 时，优先保留 Bot 显式配置的 `provider`/`model`，仅在 `hop > 0` 故障转移或定时/后台触发时走预设路由。当 `risk === "high"` 或 `targetPaths` 命中仓库 `highRiskPaths` 且开启 `triggerRules.highRiskBumpOneTier` 时，路由档位自动上调一级（封顶 `max`）。

| 预设 ID       | 档位       | 默认 `loadBalanceMode` | 只读（RO） | 叶节点隔离（Leaf） | 异构审查（Hetero） | 默认 `stepDownOnPlanApprove`                                   |
| :------------ | :--------- | :--------------------- | :--------- | :----------------- | :----------------- | :------------------------------------------------------------- |
| `coordinator` | `standard` | `priority`             | 否         | 否                 | 否                 | —                                                              |
| `plan`        | `plan`     | `priority`             | 否         | 是                 | 否                 | `impl`                                                         |
| `architect`   | `plan`     | `priority`             | 否         | 是                 | 否                 | `impl`                                                         |
| `review`      | `review`   | `overflow`             | 是         | 是                 | 是                 | —（`45s`，`soft 35 / hard 50`，`inc 15 / 25`，`maxTurns: 40`） |
| `impl`        | `standard` | `overflow`             | 否         | 是                 | 否                 | —                                                              |
| `scout`       | `fast`     | `least_loaded`         | 是         | 是                 | 否                 | —                                                              |
| `scheduled`   | `fast`     | `least_loaded`         | 否         | 是                 | 否                 | —                                                              |
| `peak`        | `max`      | `priority`             | 否         | 是                 | 否                 | —                                                              |

存量旧配置中缺省 `loadBalanceMode` 的预设继续按 `"priority"` 解析，已保存的自定义模型名与 `providerConcurrencyLimits` 原样保留，不做静默替换重写。

### 9.3 双层并发计数、四阶段路由管线、熔断与只读巡检/试算 RPC

- **双层并发计数**：`RoutingFailoverManager` 同时追踪供应商级硬上限（`providerConcurrencyLimits`，默认 `{}`）与精确 `provider/model` 级软/硬上限（`softConcurrencyLimit` / `hardConcurrencyLimit`）。并发槽位在 `agents.create` 前以 `pending:*` 预占，创建成功且首回合仍活跃时迁移至 `agentId`（若首回合已结束则直接释放），并在 `agent.turn.after`、`agent.close.after`、`agent.archive.after` 原子释放。**软上限永不拒绝占槽**。
- **固定四阶段过滤与软饱和禁降档**：`ModelRouter.resolve()` 严格按四步执行：**①** `excludePresets` / `disallowedFallbacks` / `requiredCaps` → **②** 实时可用性 / 硬并发上限 / 熔断 / 精确或供应商级 `excludeProviders` → **③** 异构跨家族排重 → **④** `loadBalanceMode`（`priority` / `overflow` / `least_loaded`）选优。`overflow` 与 `least_loaded` 仅在同级候选池内分流；当同级候选全部软饱和（未达硬上限或熔断）时，在同级池选占用率最低者，**绝不因软饱和降档到 `tier_down` / `default` 或误报 `circuit_open`**。
- **熔断、首字节超时与延续会话**：内存态按 provider 统计连续失败次数（`circuitBreaker.failureThreshold`，默认 `2`）、冷却 `cooldownSec`（默认 `300s`）与配额退避上限 `quotaMaxCooldownSec`（默认 `1800s`）。超过 `firstByteTimeoutSec`（默认 `60s`，`review` 默认 `45s`，范围 `5–600`）计失败并沿 `fallbackChain`（`peer_first` 优先于 `tier_down`）转移。开启 `autoRolloverPrimaryThreads` 后，跨 Provider 延续会话保留原历史并在首条消息标注 `[Routing] 原计划 X -> 实际 Y`。
- **只读巡检与试算 RPC（`daemon.read`）**：
  - `team_collab.model_routing.pool.inspect.request`：返回宿主机 provider 快照、已发现模型元数据、无厂商绑定冷启动推荐、实时 `concurrencyByProvider` / `concurrencyByModel` 与 `circuitStates`（`refresh: true` 施加有界超时）。
  - `team_collab.model_routing.preview.request`：基于未保存 `draftSettings` 与实时并发/熔断状态执行零副作用 dry-run 试算，不修改并发计数、熔断器或审计账本；显式传入不存在的 `botId` 时显式返回 `ok: false`（`failureReason: "bot_not_found"`）。

### 9.4 Plan 审批自动降档与卡死自动升档

- **Plan 审批后降档**：`plan` / `architect` 会话通过 Plan Gate 审批且配置了 `stepDownOnPlanApprove`（默认 `impl`）时，自动切换或派发到执行预设，避免继续占用高档规划模型。
- **卡死自动升档**：受 `escalation.maxAutoStepsPerTask`（默认 `1`）与 `failureStreakThreshold`（默认 `2`）约束：
  - `loop:*` 死循环默认走 `loopDefaultMode: "advisor"`，启动只读诊断会话。
  - 外层连续失败达阈值默认走 `outerFailureDefaultMode: "takeover"`，先停止旧会话再启动可写接管会话。

### 9.5 Scheme B 叶节点防嵌套与只读守卫顺序

- **叶节点防嵌套**：内置预设默认 `leaf: true`，写入 `TEAM_COLLAB_DISPATCH_LEAF=1`，在 `agent.open.before` 剥离嵌套派发工具并拦截 `bot_dispatch_agent` 调用（记录 `bot.dispatch.leaf_blocked`）。`LAZY_TOOL_CONFIG` 仅放行安全相对路径，拒绝 `..`、前导斜杠、控制字符与 shell 元字符。
- **权限守卫顺序与 `maxToolCalls` / `maxTurns` 硬熔断**：`agent.permission.before` 严格按 **`AttributionGuard → ReadonlyDispatchGuard → Plan Gate`** 执行。`kind === "plan"` 请求无条件放行通过 `ReadonlyDispatchGuard`；只读子代理上的写文件/编辑工具与变更类 shell 命令会在进入 Plan Gate 前被拒绝，并脱敏记录 `bot.dispatch.readonly_blocked`。默认 `review` 预设采用分档预算（`softMaxToolCalls: 35`、`maxToolCalls: 50`、`incrementalSoftMaxToolCalls: 15`、`incrementalMaxToolCalls: 25`、`maxTurns: 40`）；调用 `bot_dispatch_agent` 时传 `reviewMode: "incremental"` 自动选用增量档。预算控制由三部分组成：(1) 创建与 `agent.open.before` 注入 `[Tool Call Budget]` system prompt 约束；(2) `agent.permission.before` 汇总已拦截次数、宿主快照 `sessionMetrics`（`Tool calls`）与历史回合计数并在超限或已熔断时立即拒绝；(3) `agent.turn.after` 按 `turnId` 去重累计工具数与轮次，达软阈值写一次 `turn_after_soft_limit` 审计，超 `maxToolCalls` 或达 `maxTurns` 时写一次 `turn_after_hard_breaker` 审计、调用宿主 `stop` / `cancel`（回退 `archive`）终止会话，并将派发记录置为 `aborted`（附 `NO_APPROVE / budget exceeded` 原因，严禁视为 APPROVE）。由于 `@getpaseo/plugin` 不提供逐工具 `agent.tool.before` 事件，免审批只读或 `full-access` 工具在单回合内无法中途阻断，会在本回合结束时触发硬熔断。
- **事后工作区脏检（方案 C）与只读旁路收口**：本机创建（`executeCreate`、`executeUnroutedCreate` 与 `armFirstByteWatch` 接力新建）及远端创建（`executeRemoteCreate`）均在 `readonlyGuardMode: "strict"`（默认）下执行 `readonly` 能力硬拒，阻断 `prompt_only` provider（返回 `readonly_unsupported`；在宿主暴露原生只读模式前 `codex` 不进入 `review`/`scout`）。本机 `readonly: true` 派发在 `agents.create` 前调用 `inspectWorkingTreeDigest` 采集 SHA-256 基线并持久化至 `metadata["team-collab.routing"].readonlyBaseline`，追单 `executeSend` 前按需刷新基线且不重跑 `ModelRouter`；非 Git、bare 或空仓库记 `warn` 并跳过脏检，继续依赖沙箱/权限护栏而不阻塞创建或追单。`agent.turn.after` 与 `agent.close.after`（先读基线并复核工作树，再执行清理）发现工作树指纹漂移时，写入脱敏审计 `bot.dispatch.readonly_violation`（`policy_guard`，按 `(agentId, baselineDigest, currentDigest)` 去重，不记录文件明文）并在结果摘要前注入 `[READONLY_VIOLATION -> NO_APPROVE]`。

### 9.6 11 类路由与派发守卫审计事件

| 动作 ID                           | 分类                  | 风险   | 触发说明                                                                    |
| :-------------------------------- | :-------------------- | :----- | :-------------------------------------------------------------------------- |
| `bot.routing.selected`            | `workspace_lifecycle` | info   | 派发子代理完成初始路由选型。                                                |
| `bot.routing.fallback`            | `policy_guard`        | medium | 命中回退候选、首字节超时转移或 `heterogeneous_degraded` 降级。              |
| `bot.routing.switched`            | `workspace_lifecycle` | info   | 会话显式切换 `profile` 或 `provider`。                                      |
| `bot.routing.step_down`           | `workspace_lifecycle` | info   | Plan Gate 审批通过后执行自动降档。                                          |
| `bot.routing.step_down_skipped`   | `workspace_lifecycle` | info   | 跳过自动降档（未启用、已处于目标预设或不符合条件）。                        |
| `bot.routing.step_down_failed`    | `policy_guard`        | medium | 自动降档失败，但不阻断 Plan Gate 审批结果。                                 |
| `bot.routing.escalated`           | `policy_guard`        | medium | 触发 `advisor` 或 `takeover` 自动升档。                                     |
| `bot.routing.escalation_blocked`  | `policy_guard`        | medium | 自动升档被 `maxAutoStepsPerTask`、Bot 策略或预算护栏拦截。                  |
| `bot.routing.advisor_failed`      | `policy_guard`        | high   | 只读 `advisor` 诊断会话启动或运行失败。                                     |
| `bot.dispatch.leaf_blocked`       | `policy_guard`        | high   | `leaf` 叶节点子代理被剥离或拦截嵌套派发调用。                               |
| `bot.dispatch.readonly_blocked`   | `policy_guard`        | high   | `readonly` 只读子代理上的写工具、变更命令或无只读能力 provider 被拦截。     |
| `bot.dispatch.readonly_violation` | `policy_guard`        | high   | `readonly` 只读子代理结束时工作树指纹相对 `readonlyBaseline` 发生新增改动。 |

![审计日志中展示模型路由与派发守卫的中文标签及原始动作 ID](../assets/screenshots/audit-log.png)

### 9.7 7 类 L3 场景与 10 条专家配方示例及 Dry-Run 核验

具体厂商模型名仅写在运维侧宿主机配置 `teamCollabSettings.modelRouting.scenarios`，不硬编码进插件源码。每条规则遵循 `RoutingScenarioRuleSchema` 字段：`id`、`enabled`、`matchRecipes`、`matchTags`、`presetId`、`tier`、`preferredModels`、`requiredCaps`、`readonly`、`heterogeneous`、`thinkingOptionId`。

| 场景 ID             | 匹配配方（`matchRecipes`，10/10 全覆盖）            | 基准档位与约束                                    | `requiredCaps`         |
| :------------------ | :-------------------------------------------------- | :------------------------------------------------ | :--------------------- |
| `patrol-scheduled`  | `ops-host-patrol`、`ops-ci-perf-triage`             | `fast`、`readonly: true`                          | `tools`                |
| `ui-visual-qa`      | `cto-ui-visual-qa`、`cmo-media-final-review`        | `standard`、`readonly: true`                      | `vision`、`tools`      |
| `impl-fullstack`    | `cto-frontend-impl`                                 | `standard`                                        | `coding`、`tools`      |
| `b2b-content-ops`   | `cmo-b2b-copy`、`cmo-html-ppt`、`cmo-batch-pricing` | `standard`                                        | `chineseCopy`          |
| `architecture-plan` | OpenSpec / 架构设计任务（显式传 `scenario` 或标签） | `plan`                                            | `longContext`、`tools` |
| `high-risk-review`  | `cto-high-risk-review`                              | `review`、`readonly: true`、`heterogeneous: true` | `coding`、`tools`      |
| `deep-debug-peak`   | `cto-bug-triage`                                    | `standard`（升档走 `plan`/`max`）                 | `coding`、`tools`      |

以下为 `team-collab.json` 配置示例（将占位 `provider/model` 替换为宿主机模型池内的真实条目；`readonly: true` 场景仅填入通过 `readonlyGuardMode: "strict"` 校验的 provider）：

```json
{
  "modelRouting": {
    "readonlyGuardMode": "strict",
    "scenarios": {
      "patrol-scheduled": {
        "id": "patrol-scheduled",
        "enabled": true,
        "matchRecipes": ["ops-host-patrol", "ops-ci-perf-triage"],
        "tier": "fast",
        "readonly": true,
        "requiredCaps": ["tools"],
        "preferredModels": ["provider-a/fast-readonly"]
      },
      "ui-visual-qa": {
        "id": "ui-visual-qa",
        "enabled": true,
        "matchRecipes": ["cto-ui-visual-qa", "cmo-media-final-review"],
        "tier": "standard",
        "readonly": true,
        "requiredCaps": ["vision", "tools"],
        "preferredModels": ["provider-a/vision-readonly"]
      },
      "impl-fullstack": {
        "id": "impl-fullstack",
        "enabled": true,
        "matchRecipes": ["cto-frontend-impl"],
        "tier": "standard",
        "requiredCaps": ["coding", "tools"],
        "preferredModels": ["provider-a/coding-std", "provider-b/coding-std"]
      },
      "b2b-content-ops": {
        "id": "b2b-content-ops",
        "enabled": true,
        "matchRecipes": ["cmo-b2b-copy", "cmo-html-ppt", "cmo-batch-pricing"],
        "tier": "standard",
        "requiredCaps": ["chineseCopy"],
        "preferredModels": ["provider-a/copy-std"]
      },
      "architecture-plan": {
        "id": "architecture-plan",
        "enabled": true,
        "matchTags": ["architecture", "openspec"],
        "tier": "plan",
        "requiredCaps": ["longContext", "tools"],
        "preferredModels": ["provider-a/plan-pro"]
      },
      "high-risk-review": {
        "id": "high-risk-review",
        "enabled": true,
        "matchRecipes": ["cto-high-risk-review"],
        "presetId": "review",
        "tier": "review",
        "readonly": true,
        "heterogeneous": true,
        "requiredCaps": ["coding", "tools"],
        "preferredModels": ["provider-a/review-pro"]
      },
      "deep-debug-peak": {
        "id": "deep-debug-peak",
        "enabled": true,
        "matchRecipes": ["cto-bug-triage"],
        "tier": "standard",
        "requiredCaps": ["coding", "tools"],
        "preferredModels": ["provider-a/coding-std", "provider-b/coding-std"]
      }
    }
  }
}
```

**Dry-run 试算核验（`team_collab.model_routing.preview.request`）**：可在 **Settings → Plugins → Team Collab & Bots** 顶部的实时路由试算预览条，或直接调用只读 `daemon.read` RPC 进行零副作用核验（不预占并发槽位、不修改熔断状态、不写审计）。入参字段：`presetId`（必填），以及可选 `draftSettings`、`scenario`、`recipeId`、`tags`、`risk`、`triggerSource`、`producerProvider`、`producerFamily`、`requiredCaps`、`botId`。出参返回 `ok`、`loadBalanceMode`、`trace`（逐候选淘汰阶段与原因，如 `readonly_unsupported`），成功时附 `decision`/`summary`，失败时附 `failureReason`/`failureMessage`。

```json
{
  "presetId": "review",
  "recipeId": "cto-high-risk-review@v1",
  "risk": "high",
  "triggerSource": "dispatch",
  "producerProvider": "provider-b/coding-std"
}
```

## 10. 数据归属与存储位置

| 作用域                   | 存储路径                                                        | 存储内容                                                                                                                                                                                     |
| :----------------------- | :-------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **宿主机级（插件设置）** | Paseo `host` 设置（`team-collab`）                              | 成员名录（非密钥字段）、策略开关、保留周期、日预算阈值与 `modelRouting` 预设/阈值配置。                                                                                                      |
| **宿主机级（凭据文件）** | `<PASEO_HOME>/plugin-data/team-collab/secrets.json`（`0600`）   | 成员 Git 凭据以及 Bot Webhook / MCP 密钥（`botSecrets`，永不明文返回）。                                                                                                                     |
| **宿主机级（SQLite）**   | `<PASEO_HOME>/plugin-data/team-collab/usage.sqlite`（`0600`）   | 单轮用量（含 `bot:<id>`）、日汇总、交接事件、批注、预算告警与审计事件（含 `bot.routing.*` 与 `bot.dispatch.*`）。                                                                            |
| **宿主机级（Bots）**     | `<PASEO_HOME>/plugin-data/team-collab/bots/`（`0600` / `0700`） | `bots-registry.json`（含单 Bot `routingPolicy`）、`bots.sqlite`（线程、结构化任务与关联表、FTS5 记忆、触发记录）及私有目录。                                                                 |
| **宿主机级（共享视图）** | `<PASEO_HOME>/plugin-data/team-collab/saved-views.json`         | 团队共享的侧边栏命名保存视图。                                                                                                                                                               |
| **仓库级（可选只读）**   | `<repo>/.paseo/team-collab.json`                                | 可选的仓库级 `highRiskPaths`、`reviewGateMode` 与 `docsFocus` 覆盖规则。                                                                                                                     |
| **设备级（当前客户端）** | Paseo `device` 设置（`sidebar-device-prefs`）与本地状态         | 当前身份视角、`languageOverride`、侧边栏分组/密度/置顶偏好、`showTasksHeaderButton`、`botGraphShowHistory30d`（默认 `false`）、`botGraphLastRootTaskIdsByHost` 以及 Bot Dock 排序/折叠状态。 |
