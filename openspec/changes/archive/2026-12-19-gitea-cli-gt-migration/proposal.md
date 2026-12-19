# 提案：Gitea CLI 从 tea 迁移至 gt（主用 gt + 兼容 tea）

> 本文档对应任务 `tsk_533eee48ddfc4364`（父任务 `tsk_2cd049c1fadf4af0`「Gitea CLI tea→gt 项目迁移」，工作区 `wks_41fd8a9c3bc6b8bb`），并纳入关联任务 `tsk_174b358459c0483c`（`shared/turn-classifier.ts` 占位 PR URL 过滤）。精确模块设计、实测对照与 flag 核对表见 [design.md](design.md)，需求规格增量见 [specs/gitea-cli-integration/spec.md](specs/gitea-cli-integration/spec.md)，原子提交清单与验收门禁见 [tasks.md](tasks.md)。

---

## 1. 背景与现状缺口

全仓盘点 `paseo-team-collab` 后确认存在 6 类真实 `tea` 消费点（零英文单词误报），且已复现 1 个线上阻断缺陷：

1. **会话注入缺失实例地址导致 `gt` 直接失败（阻断）**：`server/attribution-guard.ts` 在 `agent.open.before` 仅注入 `GITEA_TOKEN`，未注入 `GITEA_INSTANCE_URL` 与 `GITEA_CLI_CONFIG_DIR`。在已认领工作区直接执行 `/opt/homebrew/bin/gt api user --jq '.login'` 返回 exit 2（`GITEA_TOKEN requires GITEA_CLI_HOST or GITEA_INSTANCE_URL naming its instance`），`gt auth status` 返回 exit 4。
2. **宿主机发现与 URL 兜底仅支持 `tea/config.yml`**：`server/host-discovery.ts` 与 `server/git-configurator.ts` 不识别 `gt` v2.3.0 的 `gitea-cli/{config.yml,hosts.yml}`、`credential_store: file`（`credentials/<sha256>.json`）和 `credential_store: keyring`（`gt auth token`）；`DiscoveredHostAccountSchema.source` 缺少 `"gt"`。
3. **成员隔离目录与 shim 缺失 `gt` 支持**：`GitConfigurator.ensureMemberShims` 仅生成 `xdg/<memberId>/tea/config.yml`（`0600`）与 `shims/<memberId>/tea`（`0700`），缺少按成员隔离的 `gitea-cli/` 配置目录、`shims/<memberId>/gt` 以及多实例 `--host` / `-R` 切换防冲突逻辑。
4. **未认领写命令拦截漏掉 `gt`**：`server/attribution-guard.ts` 的 `isProtectedGitWriteCommand` 仅拦截 `gh` 与 `tea`，漏拦 `gt pr create` 及官方别名 `gt pr new`；共享集合 `FORGE_CLI_FLAGS_WITH_VALUE` 缺失 `gt` 全局带值参数（包括 `-R`、`--repo`、`--host` 等），且守护提示词未列出 `gt pr create`。
5. **长轮询识别与 PR URL 分类缺陷**：`shared/live-issue.ts` 漏匹配 `gt run watch`、`gt pr checks --watch`、`gt workflow run --follow`（运行超过 10 分钟会误报 stuck）；`shared/turn-classifier.ts` 会把 `gt --help` 文档示例中的全大写占位路径 `/OWNER/REPO/pulls/<N>` 误判为真实 PR 创建并触发 `turn.pr_created`（关联任务 `tsk_174b358459c0483c`）。
6. **客户端来源标签、i18n 与双语文档滞后**：`client/owner-popover.tsx`、`client/settings-screen.tsx`、`client/locales/{en,zh-CN}.json` 与 `OVERVIEW*` / `README*` / `docs/guide*` 仍只描述 `tea`。

---

## 2. 已拍板设计决策（D1–D6）

1. **D1 迁移策略（`gt` 主用 + `tea` 渐进兼容）**：
   - 不递增 `defineSettings` 的 `version: 1`，不改动 `secrets.json` 或 SQLite 表结构。
   - 瞬态 RPC 契约 `DiscoveredHostAccountSchema.source` 扩展为 `["gt", "tea", "gh", "glab", "git-global"]`，保留 `"tea"` 以兼容混合节点、多宿主联邦与存量绑定。
2. **D2 宿主机 `gt` 异步发现、展示去重与存量 `tea:` 查找兼容**：
   - 发现链路严禁调用 `execFileSync`：`credential_store: keyring` 的 token 读取一律使用异步 `execFile`（单次超时 `1500ms`，清理 `GITEA_TOKEN` / `GITEA_INSTANCE_URL` / `GITEA_CLI_HOST` / `GITEA_CLI_USER` 并显式设 `GITEA_CLI_CONFIG_DIR`），整体受 `2500ms` 并行预算 + `AbortController` 兜底；超时或非零退出静默降级 `token: null`，不阻塞插件启动或事件循环。
   - 去重仅作用于 UI 展示列表（`discoveredAccounts`）与自动播种（`seedPrimaryMemberFromDiscovered`）；`findHostTeaLoginByNameAsync` 始终在**未去重**全量集合上查找。对存量 `tea:<name>` 绑定：若未去重 `tea` 命中且 `gt` 存在同 `(normalizedBaseUrl, lowercasedUsername)` 有效 token 项，则优先返回 `gt` token；若 `tea:` 前缀未命中（例如宿主机已删除 `tea/config.yml`），回退按 `(normalizedBaseUrl, lowercasedUsername)` 及用户名/主机名匹配 `gt` 项。
3. **D3 成员 `gitea-cli/` 隔离目录、shim 与会话 env 注入**：
   - 在 `<dataDir>/xdg/<memberId>/gitea-cli/` 下原子写入 `config.yml`、`hosts.yml` 与 `credentials/<sha256("${baseUrl}\0${user}")>.json`（目录 `0700`、文件 `0600`），每次写入同步清理过期实例的旧 `.json`；在 `<dataDir>/shims/<memberId>/` 下生成 `gt`（`0700`）并保留兼容 `tea`。
   - `agent.open.before` 成对注入 `GITEA_TOKEN`、`GITEA_INSTANCE_URL` 与 `GITEA_CLI_CONFIG_DIR`，并将 `shims/<memberId>` 前置到 `PATH`；`MANAGED_SESSION_ENV_KEYS` 同步增补 `GITEA_INSTANCE_URL`、`GITEA_CLI_HOST`、`GITEA_CLI_USER`、`GITEA_CLI_CONFIG_DIR` 以便在未认领、迁出锁定、`system-bot` 与团队待领池会话彻底剥离。
   - 成员存在 `>= 2` 个 Gitea 实例时，`shims/<memberId>/gt` 检测到 `--host` 或 `-R` 指向异构实例即 `unset GITEA_TOKEN GITEA_INSTANCE_URL GITEA_CLI_HOST`，回退读取隔离 `GITEA_CLI_CONFIG_DIR` 凭据，规避 exit 4 冲突。
4. **D4 按 CLI 拆分的带值 Flag 表与 `gt pr create/new` 拦截**：
   - 废除混用 `FORGE_CLI_FLAGS_WITH_VALUE`，按 `gt` / `tea` / `gh` 拆分 3 张带值集合；`GT_FLAGS_WITH_VALUE` 补齐 `-R`、`--repo`、`--host`、`--user`、`--sudo`、`--remote`、`--cwd`、`--json`、`-q`、`--jq`、`--template`、`--csv`（12 个 token，已通过 `gt help environment` 逐一核实），严禁把布尔 flag（`-y`、`--yes`、`--debug`、`--interactive`、`--no-input`、`-h`、`--help`、`--version`）标为带值。
   - `isProtectedGitWriteCommand` 拦截 `gt pr create` 及其官方别名 `gt pr new`，放行只读命令；守护提示词补全 `gt pr create`。
5. **D5 长轮询识别与 `turn-classifier.ts` 占位路径过滤（`tsk_174b358459c0483c`）**：
   - `shared/live-issue.ts` 覆盖 `gt run watch`、`gt pr checks ... --watch`、`gt workflow run ... --follow` 与原有 `gh`/`tea` 规则。
   - `shared/turn-classifier.ts` 独立原子提交：过滤区分大小写的全大写 `/OWNER/REPO/` 占位路径，`extractTurnArtifacts` 优先采纳 shell 工具输出中的 PR URL，缺失时再回退助手正文。
6. **D6 测试隔离防污染**：
   - `resolveEffectiveCliPaths` 与 `GitConfigurator` 构造器在调用方显式传入 `hostTeaConfigPaths: []` 且未传 `homeDir` / `hostGtConfigDirs` 时，默认将 `hostGtConfigDirs` 置为 `[]`（仅传 `hostGtConfigDirs` 时同理隔离 `tea`/`glab`/`gh`），防止 6 个既有隔离单测在装有 `gt` 的开发机误扫真实宿主机配置。

---

## 3. 交付范围与核验零消费范围

### 3.1 本变更交付范围

| 模块类别          | 涉及文件                                                                                                                                                       | 概要                                                                                                 |
| :---------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- |
| 契约与发现        | `shared/contracts.ts`, `server/host-discovery.ts`, `server/secret-store.ts`, `index.server.ts`                                                                 | `"gt"` source、异步 `gt auth token`、file store 解析、未去重查找与 `tea:` 回退、测试隔离             |
| 隔离配置与 shim   | `server/git-configurator.ts`, `index.server.ts`                                                                                                                | `gitea-cli/` 配置目录与过期 `.json` 清理、`gt` shim 及多实例切换、`gt` 优先 URL 兜底                 |
| 环境注入与拦截    | `server/attribution-guard.ts`                                                                                                                                  | 成对注入与剥离 `GITEA_*` 变量、拆分带值 flag 集合、拦截 `gt pr create` / `gt pr new`、更新守护提示词 |
| 长轮询与 URL 分类 | `shared/live-issue.ts`, `shared/turn-classifier.ts`                                                                                                            | `gt` watch/follow 规则；排除全大写 `/OWNER/REPO/` 占位路径并优先 shell 输出                          |
| UI、i18n 与文档   | `client/owner-popover.tsx`, `client/settings-screen.tsx`, `client/locales/{en,zh-CN}.json`, `OVERVIEW*.md`, `README*.md`, `docs/guide*.md`                     | `gt CLI` 来源标签、双语 key 对齐、双语文档更新                                                       |
| 自动化测试        | `tests/secret-store.test.ts`, `tests/git-configurator.test.ts`, `tests/attribution-guard.test.ts`, `tests/live-issue.test.ts`, `tests/turn-classifier.test.ts` | 覆盖 `file`/`keyring`、修订 1/2/3 回归、多实例防冲突、占位路径过滤                                   |

### 3.2 已核验零 `tea` 消费范围（不改动）

- **PR / Change-Request 监测**：`shared/forge-links.ts`、`server/triage-monitor.ts`、`client/pr-links-screen.tsx` 均消费 Paseo 宿主对象与时间线文本，不 shell out 到 `tea`，也不直接请求 Gitea REST API。
- **仓库内 Bot 模板与知识**：`server/bot-templates/harness-curator/` 与 `shared/bots.ts` `BOT_STARTER_TEMPLATES` 零 `tea` 字样，仅推荐宿主机 skill ID `"gitea"`（由 `server/bot-skills.ts` 运行时读取宿主机 `SKILL.md`）。
- **脚本、CI 与其它文档**：`server/bot-mcp-probe.ts`、`preview/showcase.ts`、`scripts/*.mjs`（`sync-paseo-registry.mjs` 仅调 `gh auth token`）、`.github/workflows/`、`paseo-plugin.json`、`package.json`、`docs/host-runtime-deltas.md`、`docs/team-bots-*.md`。

---

## 4. 不做清单

- **不删除** `tea` 兼容发现、拦截规则与 `tea` shim，避免破坏混合节点及多宿主联邦。
- **不升级** `defineSettings` 版本号（保持 `version: 1`），**不改动** `secrets.json` 或 SQLite schema。
- **不改写**宿主机运行态已部署 Bot 目录（`~/.paseo/plugin-data/team-collab/bots/` 中的 `bots-registry.json`、`conductor-a9c51e`、`bot-1d4ae3`，已另开任务 `tsk_84a8b4736d164708` 跟踪）。
- **不使用** `gt api` 替代 `server/host-discovery.ts` 现有的 `fetch(<baseUrl>/api/v1/user)`（避免额外子进程开销）。
- **不改动** Worktree 级 Git HTTPS credential helper（`cred-<memberId>.sh`），现有隔离机制已覆盖并覆写全局 `gt auth git-credential`。
