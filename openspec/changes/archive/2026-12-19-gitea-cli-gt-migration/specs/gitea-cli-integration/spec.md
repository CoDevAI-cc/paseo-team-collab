# Spec Delta

## Purpose

Define host discovery, legacy `tea` compatibility and non-deduplicated lookup, per-member isolated `gt` configuration and shims, paired session environment injection, per-binary unclaimed PR creation guards, long-wait polling detection, placeholder PR URL filtering, and bilingual UI/docs attribution for migrating Gitea CLI integration from `tea` to `gt`.

## ADDED Requirements

### Requirement: Host Gitea CLI (gt) Async Discovery with Legacy tea Compatibility and Deduplication

The plugin SHALL discover `gt` accounts (`file` and `keyring` via async `execFile`, `1500ms` timeout, zero `execFileSync`, `2500ms` total budget, stripped `GITEA_*` env), skipping `<dataDir>/xdg/` and adding transient `source: "gt"`. Deduplication applies only to UI/seeding; `findHostTeaLoginByNameAsync` searches un-deduplicated logins and upgrades or falls back `tea:` bindings to `gt`. Empty `hostTeaConfigPaths` suppresses default `gt` discovery.

#### Scenario: Host with both gt and tea for the same account deduplicates UI and serves gt token to legacy tea binding

- **WHEN** a host configures both `gt` and `tea` for the same `(normalizedBaseUrl, lowercasedUsername)` and an existing member holds `useDiscoveredTeaLogin: "tea:<user>"`
- **THEN** UI `discoveredAccounts` and auto-seeding show only the single `gt` entry (when `gt` has a usable credential), while credential refresh resolves the non-deduplicated lookup and returns the `gt` token instead of failing

#### Scenario: Legacy tea binding falls back to gt after tea config removal

- **WHEN** `tea/config.yml` is removed on a host that has a matching `gt` account
- **THEN** `findHostTeaLoginByNameAsync` falls back to matching the `gt` account by `(normalizedBaseUrl, lowercasedUsername)` or login/host identifiers and refreshes credentials successfully

#### Scenario: Keyring gt auth token lookup runs asynchronously and degrades gracefully on timeout or non-zero exit

- **WHEN** `hosts.yml` lists a `credential_store: keyring` account and `gt auth token` times out past `1500ms` or exits non-zero
- **THEN** discovery uses asynchronous `execFile` without blocking the event loop, strips conflicting `GITEA_*` env vars, records `token: null` for that account, and completes within the `2500ms` overall discovery budget

#### Scenario: Isolated tests passing empty hostTeaConfigPaths do not scan host gt config

- **WHEN** a caller passes `hostTeaConfigPaths: []` with neither `homeDir` nor `hostGtConfigDirs`
- **THEN** `resolveEffectiveCliPaths` and `GitConfigurator` treat `hostGtConfigDirs` as `[]` and do not read real host `gitea-cli` files

### Requirement: Per-Member Isolated gt Configuration, Shim Generation, and Session Environment Injection

`resolveEffectiveGiteaUrl` SHALL check `hostGtConfigDirs` before `hostTeaConfigPaths`. `ensureMemberShims` SHALL write `0600` `gitea-cli/{config.yml,hosts.yml,credentials/<sha256>.json}`, prune stale `.json` files, and emit `0700` `gt` beside legacy `tea`. Multi-instance `gt` shims MUST unset conflicting `GITEA_*` vars on `--host`/`-R` switches. Claimed sessions inject paired `GITEA_TOKEN`, `GITEA_INSTANCE_URL`, `GITEA_CLI_CONFIG_DIR`, and `PATH`; unclaimed/locked/bot sessions strip them.

#### Scenario: Claimed workspace receives paired GITEA_TOKEN, GITEA_INSTANCE_URL, GITEA_CLI_CONFIG_DIR, and gt shim

- **WHEN** an interactive agent opens in a workspace claimed by a member with a Gitea token and server URL
- **THEN** `agent.open.before` injects `GITEA_TOKEN`, `GITEA_INSTANCE_URL`, `GITEA_CLI_CONFIG_DIR`, and prepends `<dataDir>/shims/<memberId>` (containing executable `0700` `gt`) to `PATH`

#### Scenario: Multi-instance member targets secondary Gitea host via --host without exit-4 token conflict

- **WHEN** a member with two configured Gitea instances runs `gt --host <secondaryHost> api user` while `GITEA_INSTANCE_URL` points to the primary host
- **THEN** the generated `gt` shim unsets `GITEA_TOKEN`, `GITEA_INSTANCE_URL`, and `GITEA_CLI_HOST` so `gt` authenticates against `<secondaryHost>` using the isolated `GITEA_CLI_CONFIG_DIR` credential file

#### Scenario: Unclaimed or handed-off workspace strips all Gitea CLI environment variables and stale credential files are pruned on update

- **WHEN** a session opens in an unclaimed, migrated, team-pool, or `system-bot` workspace, or a member removes a previously configured Gitea instance
- **THEN** `GITEA_TOKEN`, `GITEA_INSTANCE_URL`, `GITEA_CLI_HOST`, `GITEA_CLI_USER`, `GITEA_CLI_CONFIG_DIR`, and plugin `shims/` entries are stripped from `env`, and removed instance `credentials/*.json` files are deleted during `ensureMemberShims`

### Requirement: Unclaimed PR Creation Guard, Long-Wait Polling Detection, and Placeholder PR URL Filtering for gt

`isProtectedGitWriteCommand` SHALL split value-flag sets per binary (`GT_FLAGS_WITH_VALUE` includes `-R`/`--repo`, `--host`, `--user`, `--sudo`, `--remote`, `--cwd`, `--json`, `-q`/`--jq`, `--template`, `--csv`; booleans excluded), block `gt pr create`/`new`, and mention `gt pr create` in prompts. `isLongWaitOrPollingCommand` SHALL match `gt run watch`, `gt pr checks --watch`, and `gt workflow run --follow`. `extractFirstPrUrl` SHALL skip `/OWNER/REPO/` and prefer shell output PR URLs.

#### Scenario: Guard blocks gt pr create and gt pr new with global value and boolean flags

- **WHEN** an unclaimed or locked workspace requests `gt pr create`, `gt pr new`, `gt -R org/repo pr new`, `gt --host https://git.example.com --user alice pr create --fill`, `gt -q '.number' pr create`, `gt -y --no-input pr create`, or `zsh -c "gt pr create"`
- **THEN** `isProtectedGitWriteCommand` returns `true` and the permission request is denied

#### Scenario: Guard allows read-only gt commands

- **WHEN** an unclaimed workspace executes `gt pr list`, `gt pr view 12`, `gt pr checks 12`, `gt issue list`, or `gt api repos/org/repo`
- **THEN** `isProtectedGitWriteCommand` returns `false`

#### Scenario: Long-wait detector extends stuck threshold for gt watch and follow commands

- **WHEN** an agent runs `gt run watch 34`, `gt -R org/repo run watch 34`, `gt pr checks 13 --required --watch`, or `gt workflow run ci.yml --follow`
- **THEN** `isLongWaitOrPollingCommand` returns `true`, while `gt pr list` and `gt pr checks 13` return `false`

#### Scenario: Turn classifier ignores uppercase OWNER/REPO documentation placeholders and prefers shell output PR URLs

- **WHEN** an assistant message cites an uppercase `/OWNER/REPO/pulls/<N>` placeholder path or differs from a shell tool output PR URL
- **THEN** `extractFirstPrUrl` skips the uppercase placeholder without dropping real lowercase `org/repo` URLs, and `extractTurnArtifacts` returns the shell tool output PR URL before falling back to assistant text

### Requirement: Client Source Attribution, Bilingual i18n, and Documentation Parity

`WorkspaceOwnerPopover` and `TeamCollabSettingsScreen` SHALL render dedicated labels for `source: "gt"` (`gt CLI` / `Gitea CLI (gt)`) while retaining legacy `"tea"` labels. `client/locales/en.json` and `client/locales/zh-CN.json` SHALL maintain exact key parity, and `OVERVIEW*`, `README*`, and `docs/guide*` SHALL describe `gt` as the primary Gitea CLI with `tea` retained for compatibility, without bumping `defineSettings` beyond `version: 1`.

#### Scenario: Settings screen and owner popover render gt source tags in English and Chinese without breaking legacy tea labels

- **WHEN** discovered host accounts include both `source: "gt"` and legacy `source: "tea"` records across English and Chinese locales
- **THEN** both screens display the localized `gt` and `tea` source labels and pass `tests/sidebar-ui-i18n.test.ts` with full key parity
