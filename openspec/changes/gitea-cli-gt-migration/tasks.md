# 任务清单：Gitea CLI 从 tea 迁移至 gt

本清单按原子 commit 边界拆分，全部实现项待本 OpenSpec 提案评审通过后分批落地。

---

## Commit 1：`feat(discovery): add async gt host discovery with legacy tea fallback`

- **涉及文件**：`shared/contracts.ts`、`server/host-discovery.ts`、`server/secret-store.ts`、`index.server.ts`、`tests/secret-store.test.ts`
- [ ] **T1.1 扩展瞬态来源枚举**：在 `shared/contracts.ts` 将 `DiscoveredHostAccountSchema.source` 扩展为 `z.enum(["gt", "tea", "gh", "glab", "git-global"])`（不递增 `defineSettings` `version: 1`）。
- [ ] **T1.2 `gt` 配置解析与异步 Keyring 读取（修订 3）**：在 `server/host-discovery.ts` 新增 `getDefaultHostGtConfigDirs`（跳过 `<dataDir>/xdg/`）、`parseGtConfigDefaultHost`、`parseGtHostsFromYaml`、`computeGtCredentialFileHash`（`sha256("${hostUrl}\0${user}")`）与 `resolveGtKeyringTokenAsync`（仅用异步 `execFile`，严禁 `execFileSync`，单次超时 `1500ms`，清理 `GITEA_TOKEN`/`GITEA_INSTANCE_URL`/`GITEA_CLI_HOST`/`GITEA_CLI_USER` 并设 `GITEA_CLI_CONFIG_DIR`）；`discoverHostAccountsWithSecrets` 在 `2500ms` 并行总预算下执行，`isGiteaSource` 覆盖 `gt` 与 `tea`。
- [ ] **T1.3 展示/播种去重与未去重查找兼容（修订 2）**：实现 `dedupeDiscoveredCliLogins`（仅用于 UI 展示列表与 `seedPrimaryMemberFromDiscovered`，同 `(normalizedBaseUrl, lowercasedUsername)` 且 `gt` 有效时优先 `gt`）；`findHostTeaLoginByNameAsync`（与同步文件版 `findHostTeaLoginByName`）在**未去重**全量集合查找，命中 `tea:<target>` 时优先升级为同 `(normalizedBaseUrl, lowercasedUsername)` 有效 `gt` token，未命中 `tea:` 时回退匹配 `gtLogins`。
- [ ] **T1.4 测试隔离防污染**：`resolveEffectiveCliPaths` 在调用方显式传 `hostTeaConfigPaths: []` 且未传 `homeDir` / `hostGtConfigDirs` 时将 `gtDirs` 置 `[]`（反之仅传 `hostGtConfigDirs` 时隔离 `tea`/`glab`/`gh`）。
- [ ] **T1.5 `SecretStore` 与 RPC 接线**：透传 `hostGtConfigDirs` 与可选 `readGtTokenAsync`；新增 `upsertMemberAsync` 并在 `index.server.ts` 的 `teamCollabMemberUpsertRpc` 改调异步入口；`selectPrimarySeedItem` 优先 `gt && isDefault`；`syncHostAccounts` 的 `matchesExplicitSyncFilter` 对 `source === "gt"` 同时匹配 `tea:` 前缀过滤键。
- **验收条件（`tests/secret-store.test.ts`）**：
  - 解析 `gt` 的 `config.yml` + `hosts.yml`（多实例、同实例多账号、`credential_store: file` 读 `credentials/<sha256>.json`、`credential_store: keyring` 走注入异步回调、`auth_method: ssh` 无 token 有 `ssh_key`）。
  - 修订 2 回归：存量 `useDiscoveredTeaLogin: "tea:<user>"` + 本机 `gt`/`tea` 同账号并存 → 刷新成功、token 来自 `gt`、UI `discoveredAccounts` 不重复；删掉 `tea/config.yml` 后仍可回退匹配 `gt`。
  - 修订 3 回归：`gt auth token` 超时/非零退出静默降级 `token: null` 且源码无 `execFileSync`；`selectPrimarySeedItem` 优先 `gt` default；仅传 `hostTeaConfigPaths: []` 不扫描宿主机真实 `gitea-cli`。

---

## Commit 2：`feat(git): generate per-member isolated gt config and shim`

- **涉及文件**：`server/git-configurator.ts`、`index.server.ts`、`tests/git-configurator.test.ts`
- [ ] **T2.1 构造器透传与 URL 兜底**：`GitConfiguratorOptions` 新增 `hostGtConfigDirs` 与 `realGtBin`（显式传 `hostTeaConfigPaths: []` 且未传 `hostGtConfigDirs` 时默认 `[]`）；`resolveEffectiveGiteaUrl` 先扫 `hostGtConfigDirs` 再回退 `hostTeaConfigPaths`。
- [ ] **T2.2 隔离目录、清理过期凭据与双 shim 生成**：泛化 `resolveRealBinary("gt" | "tea")`（跳过 `<dataDir>/shims/*`）；`ensureMemberShims` 在 `xdg/<m>/gitea-cli/` 原子写入 `config.yml`、`hosts.yml` 与 `credentials/<sha256>.json`（目录 `0700`、文件 `0600`）并删除过期实例 `.json`；同目录生成 `shims/<m>/gt`（`0700`，成员配 `>= 2` 实例且切换 `--host` / `-R` 至异构主机时 `unset GITEA_TOKEN GITEA_INSTANCE_URL GITEA_CLI_HOST`），保留兼容 `tea` shim；无 Gitea token 时完整清理目录。
- [ ] **T2.3 `index.server.ts` 构造参数接线**：创建 `GitConfigurator` 时透传 `hostGtConfigDirs` 与可选 `realGtBin`。
- **验收条件（`tests/git-configurator.test.ts`）**：
  - 校验 `xdg/<m>/gitea-cli/{config.yml,hosts.yml,credentials/<sha256>.json}`（`0600`）与 `shims/<m>/gt`（`0700`）生成及哈希正确性。
  - 删除/替换 Gitea 实例后过期 `credentials/*.json` 被清理。
  - 无 `tea/config.yml` 时 `resolveEffectiveGiteaUrl` 正确回退到 `gitea-cli/{config.yml,hosts.yml}`。
  - 多实例成员执行 `shims/<m>/gt --host <hostB>` 自动剥离冲突 env 并走 `GITEA_CLI_CONFIG_DIR`；非 Gitea 成员不生成 `gt` / `tea` shim。

---

## Commit 3：`feat(guard): inject GITEA_INSTANCE_URL/GITEA_CLI_CONFIG_DIR and guard gt pr create/new`

- **涉及文件**：`server/attribution-guard.ts`、`tests/attribution-guard.test.ts`
- [ ] **T3.1 会话 env 成对注入与剥离**：`MANAGED_SESSION_ENV_KEYS` 增补 `GITEA_INSTANCE_URL`、`GITEA_CLI_HOST`、`GITEA_CLI_USER`、`GITEA_CLI_CONFIG_DIR`；`handleAgentOpenBefore` 认领工作区注入 `GITEA_TOKEN`、`GITEA_INSTANCE_URL`、`GITEA_CLI_CONFIG_DIR` 与前置 `shims/<m>` 的 `PATH`。
- [ ] **T3.2 分 CLI 带值 Flag 集合与拦截（修订 1）**：将 `FORGE_CLI_FLAGS_WITH_VALUE` 拆为 `GT_FLAGS_WITH_VALUE`（`-R`, `--repo`, `--host`, `--user`, `--sudo`, `--remote`, `--cwd`, `--json`, `-q`, `--jq`, `--template`, `--csv`，严禁纳入 `-y`/`--yes`/`--debug`/`--interactive`/`--no-input`/`-h`/`--help`/`--version`）、`TEA_FLAGS_WITH_VALUE` 与 `GH_FLAGS_WITH_VALUE`；拦截 `gt pr create` 及官方别名 `gt pr new`；更新 `buildUnclaimedGuardSystemPrompt` 与 `buildMigratedGuardSystemPrompt` 文案加入 `gt pr create`。
- **验收条件（`tests/attribution-guard.test.ts`）**：
  - 拦截用例：`gt pr create`、`gt pr new`、`gt -R org/repo pr new`、`gt --host https://git.ezcloud.cc --user jerry pr create --fill`、`gt -q '.number' pr create`、`gt -y --no-input pr create`、`zsh -c "gt pr create"`。
  - 放行用例：`gt pr list`、`gt pr view 12`、`gt pr checks 12`、`gt issue list`、`gt api repos/o/r`。
  - 环境断言：认领工作区同时注入 `GITEA_TOKEN`、`GITEA_INSTANCE_URL`、`GITEA_CLI_CONFIG_DIR` 与 `shims/<m>` `PATH`；未认领、迁出锁定、`system-bot`、移交团队池彻底剥离上述全部变量与 `shims/` 路径。

---

## Commit 4a：`feat(live-issue): recognize gt watch and follow polling commands`

- **涉及文件**：`shared/live-issue.ts`、`tests/live-issue.test.ts`
- [ ] **T4a.1 扩展长轮询正则**：将 `LONG_WAIT_POLLING_PATTERNS` 拆为 3 条正则，覆盖 `gt run watch`（含前置 flag）、`gt pr checks ... --watch`、`gt workflow run ... --follow` 及原有 `gh` / `tea` 匹配。
- **验收条件（`tests/live-issue.test.ts`）**：
  - `gt run watch 34`、`gt -R o/r run watch 34`、`gt pr checks 13 --required --watch`、`gt workflow run ci.yml --follow` 返回 `true`；`gt pr list`、`gt pr checks 13` 返回 `false`。

---

## Commit 4b：`fix(turn-classifier): filter OWNER/REPO placeholder PR URLs and prefer shell output`

- **涉及文件**：`shared/turn-classifier.ts`、`tests/turn-classifier.test.ts`（对应独立任务 `tsk_174b358459c0483c`）
- [ ] **T4b.1 占位路径过滤与优先级调整**：在 `extractFirstPrUrl` 过滤区分大小写的全大写 `/OWNER/REPO/` 占位路径；在 `extractTurnArtifacts` 拆分 shell 输出候选与助手正文候选，优先取 shell 输出中的 PR URL。
- **验收条件（`tests/turn-classifier.test.ts`）**：
  - 助手文本包含全大写 `/OWNER/REPO/pulls/<N>` 占位示例时返回 `null`（不误触发 `turn.pr_created`）。
  - 同时存在 shell 输出 PR URL 与助手正文占位/其他 PR URL 时优先返回 shell 输出 URL。
  - 既有小写 `org/repo`、`org/app` 用例全部通过。

---

## Commit 5：`feat(ui,docs): add gt source badges, bilingual i18n, and updated docs`

- **涉及文件**：`client/owner-popover.tsx`、`client/settings-screen.tsx`、`client/locales/en.json`、`client/locales/zh-CN.json`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`、`README.md`、`README.zh-CN.md`、`docs/guide.md`、`docs/guide.zh-CN.md`
- [ ] **T5.1 客户端来源标签与 i18n**：`getHostSourceLabel` 与 `getDiscoveredSourceLabel` 新增 `case "gt"`；双语 locale 同步新增 `popover.sourceGt` 与 `settings.discoveredSourceGt`，更新 `settings.syncHostHint` 与 `settings.policyBlockUnclaimedHint`。
- [ ] **T5.2 双语文档同步**：更新 6 份中英文文档关于 `gitea-cli/` 发现、成对 `GITEA_*` 注入、`gt` shim 与 `gt pr create`/`new` 拦截的说明。
- **验收条件**：`tests/sidebar-ui-i18n.test.ts`、`tests/native-styles.test.tsx`、`tests/manifest-assets.test.ts` 全绿；en / zh-CN 均正确显示 `gt` 与兼容 `tea` 来源标签。

---

## 验收门禁（G1–G3）

- [ ] **G1 全量自动化门禁**：运行 `npm run check:agent`（typecheck + `oxlint --deny-warnings` + `oxfmt --check` + 全量 Vitest + Vite preview build + `npm pack --dry-run`）全部通过。
- [ ] **G2 真实浏览器视觉回归**：运行 `npm run preview:verify`，确认 280px Dark/Light 侧栏与设置页/Workbench 零 console 报错。
- [ ] **G3 真机只读冒烟与归档校验**：执行 `paseo plugin reload team-collab`，在认领工作区新开会话中运行 `gt auth status`（exit 0）与 `gt api user --jq '.login'`（exit 0，不打印 token）；核验 `shims/<memberId>/gt` 权限 `0700`、`xdg/<memberId>/gitea-cli/credentials/*.json` 权限 `0600`；完成后执行 `openspec archive gitea-cli-gt-migration` 与 `openspec validate --archived`。
