# 提案：七层进化分界固化、`user_override` / `knowledge` 自进化打通与一句话建 Bot MVP

> 本变更在 `paseo-team-collab` 中固化 Team Bots 七层认知资产分界，新增 `user_override` 进化目标（共享画像仍只允许人类修改），将 `periodic-learning` 升级为 v4（补充路由判定顺序与 3 条 `knowledge` 正向触发规则），记录 `periodic-learning` 停用根因结论，并在创建 Bot 弹窗中加入纯前端「一句话建 Bot」草稿生成入口。

## 1. 背景与目标

- 现有 `BotEvolutionTargetSchema` 仅支持 `soul`、`agents`、`private_skill`、`knowledge`，缺乏 Bot 私有 `USER.md`（`user_override`）提案入口；护栏与默认提示词也未清晰界定七层边界。
- 运行态核查（只读 SQLite 副本）显示：`bot_evolution_proposals` 共 29 条全部为 `accepted`（`agents` 14 / `soul` 9 / `private_skill` 6 / `knowledge` 0），7 个 Bot 的 `knowledge/` 目录均为 0 文件；29 条提案时间全天散布，全部来自交互对话而非定时复盘。
- 创建 Bot 时需要手动逐项填写或展开 `SOUL.md` 与 `AGENTS.md`，缺少基于一句话描述并发生成草稿的轻量入口。

## 2. 七层分界（单一事实源）

| 层                                       | 存储                                                   | 作用域                           | 谁能改                                                    | 自动优化 | 存什么（正例）                                                                              | 反例（不放这里）                                     |
| :--------------------------------------- | :----------------------------------------------------- | :------------------------------- | :-------------------------------------------------------- | :------- | :------------------------------------------------------------------------------------------ | :--------------------------------------------------- |
| `shared profile` (member/team)           | `profiles/members/<id>.md`、`profiles/teams/<slug>.md` | 跨 Bot（成员/团队所有 Bot 共享） | 仅本人/团队成员在 UI 手动                                 | 禁止提案 | owner 身份、时区、语言、决策与协作偏好、展示/交付基线                                       | Bot 人设、操作规程、会话事实                         |
| `USER.md` (`user_override`)              | `<bot>/USER.md`                                        | 单 Bot 私有                      | 本人手动 + `bot_propose_evolution target='user_override'` | 新增支持 | 仅「本 Bot 对共享 profile 的私有覆写/补充」（专用输出偏好、特定项目上下文）                 | 重复共享 profile 已有事实；Bot 自身规程              |
| `MEMORY.md` (+ `memory/daily`, `topics`) | `<bot>/MEMORY.md`、`memory/*.md`                       | 单 Bot                           | 本人手动 + `bot_memory_write` 直写（免审批）              | 自动直写 | 核心记忆：活跃上下文、项目快照、偏好去重合并；`daily` 日志；`topics` 专题                   | 静态规则（升 soul/agents）；稳定参考（升 knowledge） |
| `SOUL.md` (`soul`)                       | `<bot>/SOUL.md`                                        | 单 Bot                           | 手动 + `target='soul'`                                    | 已支持   | 角色身份、沟通风格、价值观、判断立场、红线                                                  | 启动例程、工具清单、SOP、会话事实、owner 事实        |
| `AGENTS.md` (`agents`)                   | `<bot>/AGENTS.md`                                      | 单 Bot                           | 手动 + `target='agents'`                                  | 已支持   | 启动例程、协作/委派协议、工具用法约定、验证门禁、输出格式                                   | 人设、owner 事实、静态参考、单类任务 SOP             |
| `private_skill`                          | `<bot>/skills/<id>/SKILL.md` + `references/*.md`       | 单 Bot                           | 手动 + `target='private_skill'`                           | 已支持   | 可复用多步 SOP / playbook（frontmatter `name`/`description`）                               | 一次性任务步骤；全局政策；静态事实                   |
| `knowledge`                              | `<bot>/knowledge/<slug>.md`                            | 单 Bot（按需加载）               | 手动 + `target='knowledge'`                               | 打通触发 | 稳定只读参考：架构事实、运行手册、表结构/命令/路径速查（frontmatter `title`/`when_to_use`） | 易变日志（`memory/`）；人设/规程                     |

### 路由判定顺序

1. owner/team 事实 -> `shared profile`（人写，禁提案）
2. 本 Bot 对 owner 的私有补充 -> `user_override`
3. 易变上下文/日志/偏好 -> `MEMORY.md` / `memory/`
4. 「我是谁 / 怎么说话 / 什么不能做」 -> `soul`
5. 「每回合怎么干 / 用什么工具 / 什么门禁」 -> `agents`
6. 「某类任务多步操作手册」 -> `private_skill`
7. 「查得到、少变的参考事实」 -> `knowledge`

### `knowledge` 正向触发（满足任一即提议）

- `(a)` 本周期 >=2 次会话重复查证同一事实（路径、端口、表结构、命令）；
- `(b)` `bot_recent_work_digest` 中出现的稳定环境事实（host、repo、目录布局、版本）；
- `(c)` `memory/daily` 或 `memory/topics` 中被 >=2 次引用且 30 天内未变的段落 -> 升级为 `knowledge`，并在原 memory 处留一行指针。

## 3. 范围（A–D）

- **A. `user_override` 进化目标**：扩展 `BotEvolutionTargetSchema` 与全链路穷举分支（propose / SQLite 解析 / accept / reject / Inbox / Inspector `profile` 子 tab / i18n），更新护栏口径。
- **B. `knowledge` 触发与 prompt v4**：`BOT_LEARNING_PROMPT_VERSION` 升至 `4`，`buildDefaultLearningSchedule` 第 5 步纳入路由顺序、七层定义与 3 条 `knowledge` 正向触发；`isLegacyDefaultLearningPrompt` 覆盖 v1/v2/v3 旧模板；同步默认 `AGENTS.md` 工具提示。
- **C. `periodic-learning` 停用根因核查**：确认 4 个 Bot 的 `enabled: false` 系 2026-12-20 方案 X 重组的人工停用决策，非代码缺陷；不自动重新打开或强行补建，补充回归测试保证 `updateBot` 与 `refreshLegacyLearningSchedules` 不篡改用户配置。
- **D. 一句话建 Bot MVP（纯前端）**：`BotEditorModal` 创建模式在 `SOUL.md` 上方增加一句话输入与生成按钮，通过 `Promise.allSettled` 并发调用 `optimizeText`（`bot_soul` 与 `bot_agents`），展示「AI 草稿」标记并保留逐项 `AgentTextAssist`。

## 4. 不做清单

- 不将 `shared profile`（`profiles/members/*`、`profiles/teams/*`）纳入自动进化提案。
- 不自动重新启用用户已关闭的 `periodic-learning`，也不静默为缺省 Bot 补建该日程。
- 一句话建 Bot MVP 不自动点击创建、不选 provider/model、不绑定 MCP、不修改 `USER.md`。
- 不升级 `package.json` 版本号或 README 版本徽章，不执行 OpenSpec 归档。
- 不修改 `server/bot-templates/harness-curator/` 与本机运行态数据。
