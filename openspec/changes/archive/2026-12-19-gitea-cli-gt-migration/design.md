# 技术设计：Gitea CLI 从 tea 迁移至 gt（主用 gt + 兼容 tea）

本文档定义 `paseo-team-collab` 将 Gitea CLI 主链路从 `tea` 迁移到 `gt` v2.3.0 的模块改动、实测对照、异步 Keyring 发现、未去重查找兼容、按成员隔离 shim、分 CLI 带值 flag 拦截、长轮询检测与占位 PR URL 过滤方案。全文已落实 CTO 评审全部 3 项强制修订。

---

## 一、整体分层架构与受影响模块清单

所有模块遵守 `tests/host-modules.test.ts` 与 `tests/sidebar-ui-i18n.test.ts` 边界：`client/` 与 `shared/` 仅导入白名单依赖，相对导入带 `.js`/`.json` 后缀，不从 `preview/` 导入。

| 模块路径                                                                                   | 提交分组     | 改动要点                                                                                                                                                                                                                                                                                                                                |
| :----------------------------------------------------------------------------------------- | :----------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared/contracts.ts`                                                                      | Commit 1     | `DiscoveredHostAccountSchema.source`（瞬态 RPC）枚举新增 `"gt"`，保留 `"tea"`；`defineSettings` 维持 `version: 1`                                                                                                                                                                                                                       |
| `server/host-discovery.ts`                                                                 | Commit 1     | 新增 `getDefaultHostGtConfigDirs`、`parseGtConfigDefaultHost`、`parseGtHostsFromYaml`、`computeGtCredentialFileHash`、`resolveGtKeyringTokenAsync`（纯异步 `execFile`，零 `execFileSync`）、`dedupeDiscoveredCliLogins`、`findHostTeaLoginByNameAsync`（未去重查找 + `tea:` 回退/升级 `gt`）；`resolveEffectiveCliPaths` 测试隔离防污染 |
| `server/secret-store.ts`                                                                   | Commit 1     | 透传 `hostGtConfigDirs` 与可选 `readGtTokenAsync`；新增 `upsertMemberAsync`；`selectPrimarySeedItem` 优先 `gt` default；`syncHostAccounts` 支持 `tea:` 过滤匹配 `gt` 项并对展示结果去重                                                                                                                                                 |
| `index.server.ts`                                                                          | Commit 1 / 2 | `teamCollabMemberUpsertRpc` 改调 `secretStore.upsertMemberAsync`；构造 `GitConfigurator` 透传 `hostGtConfigDirs` 与可选 `realGtBin`                                                                                                                                                                                                     |
| `server/git-configurator.ts`                                                               | Commit 2     | `resolveEffectiveGiteaUrl` 先扫 `hostGtConfigDirs` 再回退 `hostTeaConfigPaths`；泛化 `resolveRealBinary("gt" \| "tea")`；`ensureMemberShims` 写 `xdg/<m>/gitea-cli/{config.yml,hosts.yml,credentials/<sha256>.json}` 并清理过期 `.json`，同目录生成 `shims/<m>/gt`（含多实例防冲突）及兼容 `tea` shim                                   |
| `server/attribution-guard.ts`                                                              | Commit 3     | `MANAGED_SESSION_ENV_KEYS` 增补 4 个 `GITEA_*` 变量；`handleAgentOpenBefore` 成对注入 `GITEA_TOKEN` + `GITEA_INSTANCE_URL` + `GITEA_CLI_CONFIG_DIR` 与 `PATH`；拆分 `GT_FLAGS_WITH_VALUE` / `TEA_FLAGS_WITH_VALUE` / `GH_FLAGS_WITH_VALUE`；拦截 `gt pr create` / `gt pr new` 并更新守护提示词                                          |
| `shared/live-issue.ts`                                                                     | Commit 4a    | `LONG_WAIT_POLLING_PATTERNS` 拆为 3 条正则，覆盖 `gt run watch`、`gt pr checks ... --watch`、`gt workflow run ... --follow`                                                                                                                                                                                                             |
| `shared/turn-classifier.ts`                                                                | Commit 4b    | 独立提交（`tsk_174b358459c0483c`）：`extractFirstPrUrl` 过滤全大写 `/OWNER/REPO/` 占位路径，`extractTurnArtifacts` 优先采纳 shell 工具输出中的 PR URL                                                                                                                                                                                   |
| `client/owner-popover.tsx`, `client/settings-screen.tsx`, `client/locales/{en,zh-CN}.json` | Commit 5     | 来源标签新增 `case "gt"` 与 `popover.sourceGt` / `settings.discoveredSourceGt`，更新 `syncHostHint` / `policyBlockUnclaimedHint`，双语 key 全对齐                                                                                                                                                                                       |
| `OVERVIEW*.md`, `README*.md`, `docs/guide*.md`                                             | Commit 5     | 同步默认扫描 `gitea-cli/`、注入 `GITEA_INSTANCE_URL` / `GITEA_CLI_CONFIG_DIR` / `gt` shim 与拦截 `gt pr create`/`new` 说明                                                                                                                                                                                                              |

---

## 二、`gt` v2.3.0 实测等价表与退出码语义

以下条目全部基于本机 `/opt/homebrew/bin/gt`（v2.3.0）只读调用与 `/tmp` 本地 mock HTTP/HTTPS 服务实测验证（未对远端 Gitea 执行任何写操作）：

| 能力维度                                   | `tea` v0.16.0 现状                                                                                                | `gt` v2.3.0 实测等价                                                                                                                                                                                                         | 关键差异与处理方式                                                                                                                                                                                               |
| :----------------------------------------- | :---------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 配置目录与文件                             | `~/Library/Application Support/tea/config.yml`<br>`$XDG_CONFIG_HOME/tea/config.yml`<br>`~/.config/tea/config.yml` | 1. `$GITEA_CLI_CONFIG_DIR`<br>2. `$XDG_CONFIG_HOME/gitea-cli`<br>3. `~/Library/Application Support/gitea-cli`<br>4. `~/.config/gitea-cli`                                                                                    | 拆分为两文件：`config.yml`（`version: "1"`, `default_host`）与 `hosts.yml`（`hosts.<url>.user`、`hosts.<url>.users.<name>.{auth_method, credential_store, ssh_key}`）                                            |
| Token 存储                                 | 明文 `logins[].token`                                                                                             | • `file`：`<configDir>/credentials/<sha256("${hostUrl}\0${user}")>.json`（mode `0600`，`{"access_token":"..."}`）<br>• `keyring`（macOS 默认）：无明文，需调 `gt auth token --host <url> --user <name>`（本机实测耗时 37ms） | 哈希前像严格包含 scheme 与 base path（如 `https://host:port/sub\0alice`）；本地 mock HTTPS 已验证合成 `config.yml` + `hosts.yml` + `credentials/<hash>.json` 可被 `gt` 直接读取                                  |
| `gt auth token` 调用方式（**CTO 修订 3**） | 无需子进程                                                                                                        | 仅对 `credential_store: keyring` 条目用**异步 `execFile`** 执行（禁止 `execFileSync`），单次 `timeout: 1500` ms                                                                                                              | 子进程 `env` 必须剥离 `GITEA_TOKEN`、`GITEA_INSTANCE_URL`、`GITEA_CLI_HOST`、`GITEA_CLI_USER` 并显式设 `GITEA_CLI_CONFIG_DIR`；超时/非零退出静默降级 `token: null`                                               |
| 会话 env 与隔离                            | `GITEA_TOKEN` + `shims/<m>/tea`（设 `XDG_CONFIG_HOME`）                                                           | `GITEA_TOKEN` + `GITEA_INSTANCE_URL` + `GITEA_CLI_CONFIG_DIR` + `shims/<m>/gt`                                                                                                                                               | 仅注 `GITEA_TOKEN` 不注 `GITEA_INSTANCE_URL` 会导致全部 `gt` 命令报 **exit 2**（`GITEA_TOKEN requires GITEA_CLI_HOST or GITEA_INSTANCE_URL naming its instance`）；`gt auth status` 报 **exit 4**                |
| 多实例 `--host` 切换                       | `tea --login` 选登录项                                                                                            | 环境含 `GITEA_TOKEN` + `GITEA_INSTANCE_URL=HostA` 时执行 `gt --host HostB ...` 实测报 **exit 4**                                                                                                                             | 成员配了 `>= 2` 个 Gitea 实例时，`shims/<m>/gt` 检测到 `--host` 或 `-R` 指向非 `$GITEA_INSTANCE_URL` 主机即 `unset GITEA_TOKEN GITEA_INSTANCE_URL GITEA_CLI_HOST`，回退读隔离 `hosts.yml` + `credentials/*.json` |
| PR 创建子命令与别名                        | `tea pr create` / `tea pulls create`                                                                              | `gt pr create` 及其官方别名 `gt pr new`                                                                                                                                                                                      | `gt` 无 `gt pull` / `gt pulls` 子命令；全局 flag 可出现在子命令前或后，须逐项按带值/布尔核对（见第五节）                                                                                                         |
| 长等待轮询                                 | `tea (run\|pr\|pull\|workflow\|actions) watch`                                                                    | `gt run watch`、`gt pr checks ... --watch`、`gt workflow run ... --follow`                                                                                                                                                   | `gt` 无 `gt pr watch`，轮询移至 `pr checks --watch` 与 `workflow run --follow`                                                                                                                                   |
| 状态探测与退出码                           | `tea api` 失败常 exit 0 返回 error JSON                                                                           | `gt auth status --json <fields>` 必带逗号分隔字段（实测可用：`active,credential_available,credential_store,error,host,method,user,verified`）；`gt api` 非 2xx 返回非零                                                      | `gt help exit-codes`：`0` 成功，`1` 一般失败/超时，`2` 用法错，`3` 取消/超时，`4` 认证缺失或拒绝，`5` run 失败，`6` head 不匹配，`8` checks pending，`130` 中断                                                  |
| Git HTTPS 凭据助手                         | Worktree `credential.<origin>.helper` 覆写                                                                        | 保持不变                                                                                                                                                                                                                     | 现有 Worktree 级配置已重置并覆写全局 `gt auth git-credential`，无需变动                                                                                                                                          |

---

## 三、宿主机 CLI 发现、异步 Keyring 读取、去重与存量查找兼容

本节完整落实 **CTO 修订 2（未去重查找与 `tea:` 兼容）** 与 **CTO 修订 3（纯异步 `execFile` 不阻塞 daemon）**。

### 3.1 `gt` 配置目录与 YAML / File Store 解析

- `getDefaultHostGtConfigDirs(env, homeDir, excludeDataDir?)`：
  1. `$GITEA_CLI_CONFIG_DIR`（非空时优先）
  2. `$XDG_CONFIG_HOME/gitea-cli`（非空时）
  3. `~/Library/Application Support/gitea-cli`
  4. `~/.config/gitea-cli`
  - 规范化 `realpath` / `resolve` 去重，并跳过位于 `<dataDir>/xdg/` 下的路径以防读回插件自己生成的成员隔离配置。
- `parseGtConfigDefaultHost(yamlContent)`：提取顶层 `default_host` 并经 `parseGiteaEndpoint` 校验 `http://` 或 `https://` 且无控制字符。
- `parseGtHostsFromYaml(hostsYaml, { defaultHost, configDir, homeDir, checkSshKeyExists })`：
  - 逐行解析 `hosts.<url>.user` 与 `hosts.<url>.users.<user>.{auth_method, credential_store, ssh_key}`（复用 `stripYamlScalar`、`resolveExistingSshKeyPath`、`parseGiteaEndpoint`）。
  - `loginName` 统一格式化为 `${user}@${parsed.host}`（避免同实例多账号或跨实例同用户名冲突）。
  - `isDefault` 为 `isDefaultHost && isActiveUser`；`source: "gt"`、`gitProvider: "gitea"`。
  - 若 `auth_method === "ssh"`，不读 token，仅记录 `sshKeyPath`。
  - 若 `credential_store === "file"`，计算 `computeGtCredentialFileHash(hostUrl, user)` = `sha256("${hostUrl}\0${user}")`，读取 `<configDir>/credentials/<hash>.json` 的 `access_token`（拒绝控制字符）。

### 3.2 异步 Keyring 读取与总预算控制（CTO 修订 3）

- **严禁 `execFileSync`**：`server/host-discovery.ts` 与 `server/secret-store.ts` 内任何 `gt auth token` 调用必须通过 `promisify(execFile)` 异步执行：
  ```ts
  // 伪代码示意：resolveGtKeyringTokenAsync
  const cleanEnv = { ...process.env };
  delete cleanEnv.GITEA_TOKEN;
  delete cleanEnv.GITEA_INSTANCE_URL;
  delete cleanEnv.GITEA_CLI_HOST;
  delete cleanEnv.GITEA_CLI_USER;
  cleanEnv.GITEA_CLI_CONFIG_DIR = configDir;
  const { stdout } = await execFileAsync(
    realGtBin,
    ["auth", "token", "--host", hostUrl, "--user", username],
    { env: cleanEnv, timeout: 1_500, signal: reqController.signal },
  );
  ```
- **并行与总预算 `2500ms`**：
  - `discoverHostAccountsWithSecrets` 共享一个 `overallController` 与 `budgetMs = 2_500`：
    - 阶段 A：`Promise.all` 并行解析全部 `gt` 的 `keyring` 账号 token（有注入 `readGtTokenAsync` 时优先走测试回调）；单次超 `1500ms`、非零退出码、缺失 `gt` 二进制或输出含控制字符时静默降级 `token: null`。
    - 阶段 B：在剩余预算内并行执行 `readHostGitGlobalIdentity` 与 `fetchUserProfile`（`GET <baseUrl>/api/v1/user`）。`isGiteaSource` 判定改为 `src === "gt" || src === "tea"`，确保 `gt` 账号同样补全邮箱与姓名。
- **`SecretStore` 异步绑定入口**：
  - 新增 `async upsertMemberAsync(memberInput, credentials)`，供 `index.server.ts` 中的 `teamCollabMemberUpsertRpc`（本身已是 `async`）调用；内部调用 `await findHostTeaLoginByNameAsync(...)` 支持异步解析 `gt` keyring token。
  - 保留同步 `upsertMember` 与 `findHostTeaLoginByName`（内部仅读取已落盘的 `file` store 与 `tea/gh/glab` YAML，绝不调用 `execFileSync`），保证既有同步单测与调用方零破坏。

### 3.3 展示/播种去重 vs 未去重查找与 `tea:` 回退（CTO 修订 2）

- **去重函数 `dedupeDiscoveredCliLogins(logins)`**（仅用于 UI 展示与自动播种）：
  - 汇总顺序固定为 `gt → tea → glab → gh`。
  - 键为 `(normalizeBaseUrl(giteaUrl), giteaUsername.toLowerCase())`（仅限 Gitea 源 `gt` 与 `tea`）。
  - 同键并存时：若 `gt` 项具备可用凭据（`Boolean(gt.token || gt.sshKeyPath)`），保留 `gt` 并隐藏冗余 `tea`；若 `gt` 因 keyring 降级无 token 且无 `sshKeyPath`，而 `tea` 有可用 token，则保留 `tea` 避免 UI 与自动播种退化为空凭据。
  - `seedPrimaryMemberFromDiscovered` 在去重后的候选集上执行，`selectPrimarySeedItem` 优先级为：`gt && isDefault` → `tea && isDefault` → 任意 `isDefault` → 首项。
- **未去重查找 `findHostTeaLoginByNameAsync`（与同步文件版 `findHostTeaLoginByName`）**：
  - 始终在**未去重**全量 `[...gtLogins, ...teaLogins, ...glabLogins, ...ghLogins]` 上查找；前缀正则升级为 `/^(gt|tea|glab|gh):(.+)$/i`。
  - 查找规则按顺序执行：
    1. **精确前缀命中 `tea:<target>`**：若在未去重 `teaLogins` 中命中 `teaMatch`，继续在 `gtLogins` 中查找同 `(normalizedBaseUrl, lowercasedUsername)` 且带非空 `token` 的 `gtMatch`；命中则**以 `gtMatch.token`（以及缺失时的 `sshKeyPath`）升级返回**，否则返回原 `teaMatch`，确保双 CLI 共存时存量 `tea:` 绑定不断供且优先使用最新 `gt` 凭据。
    2. **`tea:` 前缀未命中（例如已删除 `tea/config.yml`）**：回退至 `gtLogins`，依次尝试按调用方传入的 `(fallbackServerUrl, fallbackUsername)` 做 `(normalizedBaseUrl, lowercasedUsername)` 精确匹配、以及按 `loginName` / `giteaUsername` / `giteaHostname` 匹配。
    3. **其它前缀（`gt:` / `glab:` / `gh:`）或无前缀**：在对应来源（或未去重全量列表）按 `loginName` → 小写 `loginName` → `giteaUsername` → `giteaHostname` 匹配。
  - `SecretStore.syncHostAccounts`：`matchesExplicitSyncFilter` 对 `source === "gt"` 项同时匹配 `tea:<loginName|suggestedId|giteaUsername>` 过滤键，并在返回给 UI 的 `discoveredAccounts` 上应用 `dedupeDiscoveredCliLogins`。
  - 错误文案更新为：`Host Gitea CLI login "${name}" not found in local gt/tea config`。

### 3.4 测试隔离防污染

- `resolveEffectiveCliPaths`（`server/host-discovery.ts`）与 `GitConfigurator` 构造器（`server/git-configurator.ts`）：
  - 当 `hostTeaConfigPaths !== undefined && homeDir === undefined && hostGtConfigDirs === undefined` 时，将 `gtDirs` 强制设为 `[]`（保证既有 6 个传入 `hostTeaConfigPaths: []` 的隔离测试在装有 `gt` 的开发机上绝不误扫本机 `gitea-cli/`）。
  - 同理，当 `hostGtConfigDirs !== undefined && homeDir === undefined && hostTeaConfigPaths === undefined` 时，将 `tea`/`glab`/`gh` 默认路径强制设为 `[]`。

---

## 四、成员隔离配置目录、Shim 生成与会话环境注入

### 4.1 `server/git-configurator.ts`

- **选项与返回值扩展**：
  - `GitConfiguratorOptions` 新增可选 `hostGtConfigDirs?: string[]`、`realGtBin?: string`。
  - `MemberShimPaths` 保留 `teaShimDir`、`teaConfigPath`，新增 `cliShimDir: string | null`（与 `teaShimDir` 同路径 `<dataDir>/shims/<memberId>`）、`gtShimBin: string | null`、`gtConfigDir: string | null`（`<dataDir>/xdg/<memberId>/gitea-cli`）。
- **URL 兜底（`resolveEffectiveGiteaUrl`）**：
  - 优先扫描 `this.hostGtConfigDirs`（读 `config.yml` `default_host`，缺失时取 `hosts.yml` 首个有效 host URL），未命中再回退扫描 `this.hostTeaConfigPaths`。
- **真实二进制解析**：
  - 将 `resolveRealTeaBinary` 泛化为 `resolveRealBinary(binName: "gt" | "tea", excludeShimDir, explicitBin?)`，严格跳过 `<dataDir>/shims/` 目录防自递归。
- **`ensureMemberShims` 落盘与旧凭据清理**：
  - 当 `giteaTokenEntries.length > 0` 时，在 `xdg/<memberId>/gitea-cli/`（目录 `0700`）原子写入（文件 `0600`）：
    - `config.yml`：`version: "1"` 与 `default_host: <primaryBaseUrl>`；
    - `hosts.yml`：写入该成员全部 Gitea 实例（`user` 与 `users.<gtUser>.{auth_method: token, credential_store: file}`）；
    - `credentials/<sha256("${baseUrl}\0${gtUser}")>.json`：`{"access_token":"<token>"}`；同时扫描 `credentials/` 目录删除不在当前 `expectedHashes` 集合内的过期 `.json` 文件，防止已移除或轮换的旧实例 token 残留磁盘。
  - 在 `shims/<memberId>/` 写入 `gt`（`0700`）：
    - 固定导出 `GITEA_CLI_CONFIG_DIR='<gtConfigDir>'`。
    - 若 `giteaTokenEntries.length > 1`，在调用真实 `gt` 前用 POSIX `sh` 参数扫描检查 `--host <val>` / `--host=<val>` 与 `-R <url>` / `--repo <url>` / `--repo=<url>`；若解析出目标主机且与 `$GITEA_INSTANCE_URL` 归一化 origin+basePath 不一致，执行 `unset GITEA_TOKEN GITEA_INSTANCE_URL GITEA_CLI_HOST` 让 `gt` 从隔离 `hosts.yml` 精确取对应实例 token。
    - 找不到真实 `gt` 二进制时输出 `gt CLI binary not found on host` 至 stderr 并 `exit 127`。
  - 同目录保留 `xdg/<memberId>/tea/config.yml`（`0600`）与 `shims/<memberId>/tea`（`0700`）兼容旧脚本。
  - 无 Gitea token 时 `fs.rmSync(xdgMemberDir)` + `fs.rmSync(cliShimDir)` 一并清理（`removeMemberShims` 自动覆盖两者）。

### 4.2 `server/attribution-guard.ts`

- `MANAGED_SESSION_ENV_KEYS` 增补 4 项：`"GITEA_INSTANCE_URL"`、`"GITEA_CLI_HOST"`、`"GITEA_CLI_USER"`、`"GITEA_CLI_CONFIG_DIR"`。未认领、迁出锁定、`system-bot` 或移交团队待领池时 `stripManagedSessionEnv` 会彻底清除它们并移除 `shims/` 前缀。
- `handleAgentOpenBefore`：
  - 选中 `giteaEntry` 后解析 `effectiveGiteaUrl = this.gitConfigurator.resolveEffectiveGiteaUrl(giteaEntry.serverUrl, "gitea")`。
  - 有 `giteaEntry.token` 时注入 `nextEnv.GITEA_TOKEN = giteaEntry.token`；若 `effectiveGiteaUrl` 非空，同步注入 `nextEnv.GITEA_INSTANCE_URL = effectiveGiteaUrl`。
  - 有 `shims.gtConfigDir` 时注入 `nextEnv.GITEA_CLI_CONFIG_DIR = shims.gtConfigDir`（即使 Agent 使用绝对路径 `/opt/homebrew/bin/gt` 绕过 `PATH` shim，也无法读取宿主机 Keychain 其他成员凭据）。
  - 有 `shims.cliShimDir`（兼容别名 `shims.teaShimDir`）时前置到 `nextEnv.PATH`。

---

## 五、未认领写命令拦截与 Flag 实测核对表（CTO 修订 1）

废除混用 `FORGE_CLI_FLAGS_WITH_VALUE`，按 binary 拆分为 `GT_FLAGS_WITH_VALUE`、`TEA_FLAGS_WITH_VALUE`、`GH_FLAGS_WITH_VALUE` 3 张独立集合。解析器仅精确命中对应集合时才跳过下一个 token（`--flag=value` 由 `a.startsWith("-")` 单 token 跳过）。

### 5.1 逐项实测核对表

| CLI           | Flag                                                                | 形态                        | 纳入带值集合       | 实测证据来源                                                                                              |
| :------------ | :------------------------------------------------------------------ | :-------------------------- | :----------------- | :-------------------------------------------------------------------------------------------------------- |
| `gt` v2.3.0   | `-R`, `--repo`                                                      | 带值（`OWNER/REPO`）        | **是**             | `gt help environment` / `gt pr list --help`（`-R, --repo OWNER/REPO`）                                    |
| `gt` v2.3.0   | `--host`                                                            | 带值（`URL`）               | **是**             | `gt help environment`（`--host URL`）                                                                     |
| `gt` v2.3.0   | `--user`                                                            | 带值（`name`）              | **是**             | `gt help environment`（`--user name`）                                                                    |
| `gt` v2.3.0   | `--sudo`                                                            | 带值（`user`）              | **是**             | `gt help environment`（`--sudo user`）                                                                    |
| `gt` v2.3.0   | `--remote`                                                          | 带值（`remote`）            | **是**             | `gt help environment`（`--remote remote`）                                                                |
| `gt` v2.3.0   | `--cwd`                                                             | 带值（`directory`）         | **是**             | `gt help environment`（`--cwd directory`）                                                                |
| `gt` v2.3.0   | `--json`                                                            | 带值（`fields`）            | **是**             | `gt help environment`（`--json fields`）                                                                  |
| `gt` v2.3.0   | `-q`, `--jq`                                                        | 带值（`expression`）        | **是**             | `gt help environment`（`-q, --jq expression`，确认为 jq 表达式带值，非 `--quiet` 布尔）                   |
| `gt` v2.3.0   | `--template`                                                        | 带值（`template`）          | **是**             | `gt help environment`（`--template template`）                                                            |
| `gt` v2.3.0   | `--csv`                                                             | 带值（`fields`）            | **是**             | `gt help environment`（`--csv fields`）                                                                   |
| `gt` v2.3.0   | `-y`, `--yes`                                                       | 布尔                        | **否（严禁纳入）** | `gt help environment`（`Accept confirmations without prompting`）                                         |
| `gt` v2.3.0   | `--debug`                                                           | 布尔                        | **否（严禁纳入）** | `gt help environment`（`Log the method, URL, status...`）                                                 |
| `gt` v2.3.0   | `--interactive`                                                     | 布尔                        | **否（严禁纳入）** | `gt help environment`（`Allow prompts with machine output`）                                              |
| `gt` v2.3.0   | `--no-input`                                                        | 布尔                        | **否（严禁纳入）** | `gt help environment`（`Disable prompts and implicit editor/browser interactions`）                       |
| `gt` v2.3.0   | `-h`, `--help`, `--version`                                         | 布尔                        | **否（严禁纳入）** | `gt --help` / `gt pr --help`                                                                              |
| `tea` v0.16.0 | `-r`, `--repo`                                                      | 带值（`string`）            | **是**             | `tea pr --help`（`--repo string, -r string`）                                                             |
| `tea` v0.16.0 | `-R`, `--remote`                                                    | 带值（`string`）            | **是**             | `tea pr --help`（`--remote string, -R string`）                                                           |
| `tea` v0.16.0 | `-l`, `--login`                                                     | 带值（`string`）            | **是**             | `tea pr --help`（`--login string, -l string`）                                                            |
| `tea` v0.16.0 | `-o`, `--output`                                                    | 带值（`string`）            | **是**             | `tea pr --help`（`--output string, -o string`）                                                           |
| `tea` v0.16.0 | `-f`, `--fields`                                                    | 带值（`string`）            | **是**             | `tea pr --help`（`--fields string, -f string`）                                                           |
| `tea` v0.16.0 | `--state`                                                           | 带值（`string`）            | **是**             | `tea pr --help`（`--state string`）                                                                       |
| `tea` v0.16.0 | `-p`, `--page`                                                      | 带值（`int`）               | **是**             | `tea pr --help`（`--page int, -p int`）                                                                   |
| `tea` v0.16.0 | `--limit`, `--lm`                                                   | 带值（`int`）               | **是**             | `tea pr --help`（`--limit int, --lm int`）                                                                |
| `tea` v0.16.0 | `--debug`, `--vvv`, `--comments`, `-h`, `--help`, `-v`, `--version` | 布尔                        | **否（严禁纳入）** | `tea --help` / `tea pr --help`                                                                            |
| `gh`          | `-R`, `--repo`                                                      | 带值（`[HOST/]OWNER/REPO`） | **是**             | `gh pr create --help` / `gh pr list --help`（继承 flag）                                                  |
| `gh`          | `--hostname`                                                        | 带值（`string`）            | **是**             | `gh api --help`（`--hostname string`）                                                                    |
| `gh`          | `-q`, `--jq`                                                        | 带值（`string`）            | **是**             | `gh api --help`（`-q, --jq string`）                                                                      |
| `gh`          | `-t`, `--template`                                                  | 带值（`string`）            | **是**             | `gh api --help`（`-t, --template string`）；`gh pr create --help` 中 `-t` 为 `--title string`（同样带值） |
| `gh`          | `--help`, `--version`                                               | 布尔                        | **否（严禁纳入）** | `gh --help` / `gh pr --help`（`[=true\|false]`）                                                          |

> 误标风险示例：若误将 `gt` 的 `-y`、`--yes`、`--no-input`、`--debug` 或 `--interactive` 标为带值，则 `gt -y pr create` 会把 `pr` 当成 `-y` 的参数值吞掉，位置参数仅剩 `["create"]`，直接绕过拦截。

### 5.2 子命令匹配与守护提示词

- `bin === "gt"`：使用 `GT_FLAGS_WITH_VALUE`，拦截 `positional[0] === "pr" && (positional[1] === "create" || positional[1] === "new")`；放行 `gt pr list/view/checks`、`gt issue list`、`gt api`。
- `bin === "tea"`：使用 `TEA_FLAGS_WITH_VALUE`，保持 `(positional[0] === "pr" || positional[0] === "pull" || positional[0] === "pulls") && positional[1] === "create"`。
- `bin === "gh"`：使用 `GH_FLAGS_WITH_VALUE`，保持 `positional[0] === "pr" && positional[1] === "create"`。
- `buildUnclaimedGuardSystemPrompt` 与 `buildMigratedGuardSystemPrompt` 文案更新为：`` `git commit`、`git push`、`gh pr create`、`gt pr create` 或 `tea pr create` ``。

---

## 六、长轮询白名单与 `turn-classifier.ts` 占位路径防误触

### 6.1 `shared/live-issue.ts`

将 `LONG_WAIT_POLLING_PATTERNS` 原先的单条 `(?:gh|tea) ... watch` 拆分为 3 条正则：

- `/\b(?:gh|gt|tea)\b[^|;]*\b(?:run|pr|pull|workflow|actions?)\s+watch\b/i`（匹配 `gt run watch 34`、`gt -R O/R run watch 34`、`gh run watch`、`tea ... watch`）
- `/\b(?:gh|gt)\b[^|;]*\bpr\s+checks\b[^|;]*--watch\b/i`（匹配 `gt pr checks 13 --required --watch`）
- `/\bgt\b[^|;]*\bworkflow\s+run\b[^|;]*--follow\b/i`（匹配 `gt workflow run ci.yml --follow`）

### 6.2 `shared/turn-classifier.ts`（独立原子 commit，任务 `tsk_174b358459c0483c`）

- `PR_URL_RE` 与 `extractFirstPrUrl`：增加区分大小写的占位路径排除正则 `/\/OWNER\/REPO\/(?:pull|pulls|-\/merge_requests|merge_requests)\/\d+\b/`（不伤现有小写 `org/repo`、`org/app` 单测），命中时继续扫描后续候选而不提前返回 `null`。
- `extractTurnArtifacts`：将原先混装的 `prCandidateTexts` 拆为 `shellPrCandidateTexts` 与 `assistantPrCandidateTexts`，优先返回 `extractFirstPrUrl(shellPrCandidateTexts)`，未命中时再回退 `extractFirstPrUrl(assistantPrCandidateTexts)`，降低讨论帮助文档或计划时误触发 `turn.pr_created` 的概率。

---

## 七、客户端 UI、双语 i18n、文档与已部署 Bot 边界

- `client/owner-popover.tsx`（`getHostSourceLabel`）：新增 `case "gt": return t("popover.sourceGt")`，保留 `case "tea"`。
- `client/settings-screen.tsx`（`getDiscoveredSourceLabel`）：新增 `case "gt": return t("settings.discoveredSourceGt")`，保留 `case "tea"`。
- `client/locales/en.json` 与 `client/locales/zh-CN.json`：
  - `settings.syncHostHint` 更新为提及 `gt、gh、glab（兼容 tea）` / `gt, gh, glab (and legacy tea)`；
  - 新增 `settings.discoveredSourceGt`（`"Gitea CLI (gt)"`），保留 `discoveredSourceTea`；
  - `settings.policyBlockUnclaimedHint` 补入 `gt pr create`；
  - 新增 `popover.sourceGt`（`"gt CLI"`），保留 `popover.sourceTea`（`"tea CLI"`）。
- 双语文档（`OVERVIEW.md`、`OVERVIEW.zh-CN.md`、`README.md`、`README.zh-CN.md`、`docs/guide.md`、`docs/guide.zh-CN.md`）：同步默认扫描 `gitea-cli/`、成对注入 `GITEA_TOKEN` + `GITEA_INSTANCE_URL` + `GITEA_CLI_CONFIG_DIR` + `gt` shim 以及拦截 `gt pr create`/`new`。
- **已部署 Bot 边界**：受管 Bot 主会话在 `agent.open.before` 走 `botRuntime` 早返回，不受 `attributionGuard` 影响；经 `bot_dispatch_agent` 派发至认领工作区的子 Agent 在插件重载后自动获得修复后的 `gt` 环境；宿主机 `~/.paseo/plugin-data/team-collab/bots/` 下 3 处个性化运行态残留不在本仓内，已由任务 `tsk_84a8b4736d164708` 单独处理。

---

## 八、风险矩阵与回滚方案

| 风险                                                   | 缓解措施                                                                                                                             |
| :----------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| `gt` 后续版本变更 `credentials/<sha256>.json` 哈希前像 | 单实例同时依赖官方环境变量 `GITEA_TOKEN` + `GITEA_INSTANCE_URL`；单测覆盖合成格式与本机 `gt` 可选验证                                |
| macOS Keychain 在 daemon 启动期弹窗或卡死              | 仅对 `credential_store: keyring` 异步调用 `execFile`，单次超时 `1500ms`，总预算 `2500ms`，失败降级 `token: null`                     |
| 开发机装有 `gt` 污染现有隔离单测                       | `resolveEffectiveCliPaths` 与 `GitConfigurator` 在显式传 `hostTeaConfigPaths: []` 且未传 `hostGtConfigDirs` 时同步禁用 `gt` 默认路径 |
| 多宿主联邦中旧客户端不识别 `source: "gt"`              | 客户端 `switch` 均有 `default` 分支；`source` 仅在瞬态 RPC 返回，不落盘 `settings` / `roster.json` / `secrets.json`                  |

**回滚方案**：本变更不修改 SQLite schema、`secrets.json` 格式或 `defineSettings` `version: 1`。出现异常时直接 `git revert` 对应 commit 并执行 `paseo plugin reload team-collab` 即可秒级回退；已生成的 `xdg/<m>/gitea-cli/` 与 `shims/<m>/gt` 在旧版本中不被读取，零副作用。
