# Spec Delta: knowledge-four-layer-scopes

## Purpose

Add four-layer read-only Markdown knowledge scopes (`host`, `team`, `member`, `bot`) with zero-migration `shared <-> host` compatibility, strict path and symlink security hardening, and reserved Hub Phase 2 metadata across PR-1 to PR-3.

## ADDED Requirements

### Requirement: Four-Layer Knowledge Scopes and Permanent Shared Alias Normalization

The plugin SHALL define `BOT_KNOWLEDGE_SCOPES = ["host", "team", "member", "bot"]` with `BotKnowledgeScopeEnumSchema`, and `BotKnowledgeScopeSchema` SHALL normalize `"shared"` to `"host"` via `z.preprocess` (no `.transform()`) so `z.toJSONSchema()` works in Zod 4.6.7. Shared identity schemas SHALL live in `shared/bots.ts` and be re-exported without circular imports.

#### Scenario: Legacy shared scope normalizes to host across schemas and RPC contracts

- **WHEN** a caller or persisted record supplies `scope: "shared"` to `BotKnowledgeScopeSchema`, `teamCollabBotsKnowledgeReadRpc`, `teamCollabBotsKnowledgeSaveRpc`, `teamCollabBotsKnowledgeDeleteRpc`, or `bot_knowledge_read`
- **THEN** the parsed scope is `"host"`, invalid scopes are rejected, and `z.toJSONSchema(BotKnowledgeScopeSchema)` succeeds without throwing

### Requirement: Host Admin and Team Metadata Settings at Version 1

`TeamCollabSettingsSchema` (keeping `teamCollabSettings.version` at `1`) SHALL add `hostAdminMemberIds` (default `[]`, max 64 valid member IDs) and `teamMetadata` keyed by `TeamSlugSchema` with optional `displayName`, `description`, and positive integer `hubGroupId` (all using defensive `.catch().default()`). `TeamCollabPoliciesSchema` SHALL expose optional `hostAdminMemberIds`.

#### Scenario: Corrupt hubGroupId or hostAdminMemberIds fall back cleanly

- **WHEN** `teamCollabSettings` contains an invalid `hubGroupId` (such as `0`, negative, float, or string) or invalid `hostAdminMemberIds` while sibling settings remain valid
- **THEN** invalid fields fall back safely, valid sibling settings are preserved, and `z.toJSONSchema(teamCollabSettings.schema)` succeeds

### Requirement: Extended BotKnowledgePolicy With Zero-Migration Loading

`BotKnowledgePolicySchema` SHALL keep `mode`, `externalMcpIds`, and `includeHostShared`, and SHALL add `includeTeamKnowledge` (default `true`), `includeMemberKnowledge` (default `true`), and `teamSlugs` (default `[]`, max 16 valid `TeamSlug` entries). `normalizeBotKnowledgeTeamSlugs` SHALL trim, lowercase, validate, deduplicate preserving order, and cap at 16. Legacy `bots-registry.json` files without the new fields SHALL load without migration.

#### Scenario: Legacy registry and invalid teamSlugs load safely

- **WHEN** a legacy bot record omits `includeTeamKnowledge`, `includeMemberKnowledge`, and `teamSlugs`, or contains invalid or more than 16 `teamSlugs`
- **THEN** missing fields default to `true`, `true`, and `[]`, invalid or oversized `teamSlugs` fall back to `[]` without dropping valid sibling policy fields, and `cloneDefaultBotKnowledgePolicy()` returns isolated arrays

### Requirement: Zero-Migration shared to host Filesystem Compatibility

`BotStore` SHALL create `knowledge/host`, `knowledge/teams`, and `knowledge/members` with mode `0o700`, and SHALL NOT move or eagerly create `knowledge/shared`. Host operations SHALL treat `knowledge/host` as primary and `knowledge/shared` as read-only fallback with `scope: "host"`, cleaning legacy regular files on write/delete.

#### Scenario: Legacy shared file remains readable, yields to host on collision, and cleans up on write or delete

- **WHEN** `knowledge/shared/legacy.md` exists before `new BotStore({ dataDir })` is constructed
- **THEN** the file is not moved at startup, listing and reading merge `host/` first and fall back to `shared/` as `scope: "host"` with `scopeId: null` (omitted in list), writing `legacy.md` writes `knowledge/host/legacy.md` (`0o600`) and unlinks only a regular non-symlink file in `knowledge/shared/` (ignoring `ENOENT`, symlinks, and dirs), and deleting cleans both sides and returns `true` for a `shared/`-only file

### Requirement: Strict Path Normalization and Symlink Escape Defense

`normalizeKnowledgeRelPath` SHALL reject blank, null-byte, traversal, dot-segment, leading/trailing-slash, and bare `knowledge`/`.md` paths. `assertRealpathInside` SHALL enforce lexical and realpath containment (macOS `/var` safe) via segment `lstatSync` symlink rejection. Store ops SHALL validate `dataDir -> scopeRootDir` and `scopeRootDir -> targetPath`, enforce `0o700`/`0o600` atomic writes, reject `scopeId` on `host`, and require valid `scopeId` on `team`/`member`/`bot`.

#### Scenario: Traversal paths and symlink escapes are blocked

- **WHEN** a caller supplies traversal paths (such as `../x.md`, `knowledge/./a.md`, `a\\..\\b.md`, or `sub/doc/`), invalid `scopeId`, a non-empty `scopeId` for `host`, or a symlinked file, subdirectory, or scope root escaping its root
- **THEN** the store rejects the operation with an error while directory listing skips symlink entries inside a valid directory

### Requirement: Hub Phase 1 Independence and Promotion Boundary

Phase 1 SHALL make zero Hub schema or API changes and only reserve optional `teamMetadata[slug].hubGroupId`. `promoteSkillForBot` SHALL block `knowledge/members/`, `knowledge/teams/`, `knowledge/host/`, `knowledge/shared/`, and non-bot scopes locally with `FORBIDDEN_TARGET`, and SHALL never send `scope`, `scopeId`, or `knowledge/*.md` paths to Hub's `.strict()` endpoint. Future Phase 2 promotion SHALL allow only sanitized `host`/`team` PR-only flows.

#### Scenario: Scoped knowledge directories cannot be promoted directly to Hub

- **WHEN** `promoteSkillForBot` is called for an accepted knowledge proposal pointing to `knowledge/members/...`, `knowledge/teams/...`, `knowledge/host/...`, or `knowledge/shared/...`
- **THEN** it returns `{ status: "blocked_local", code: "FORBIDDEN_TARGET" }` without invoking `fetch`

### Requirement: PR-2 Runtime Permissions, Intersection, and Evolution Proposal Controls

In PR-1, `BotRuntime` SHALL fail closed on `team` and `member` knowledge RPCs while preserving `host`, `shared`, and `bot`. PR-2 SHALL enforce `hostAdminMemberIds`, `team`/`member` ACLs, dynamic `teamSlugs ∩ owner.teams` intersection, read-only `member` proposals for Personal Bots, prohibition of bot `host`/`team` proposals, and grouped 4-layer `[Knowledge Index]` prompts.

#### Scenario: PR-1 fails closed on deferred scopes until PR-2 enables runtime ACLs

- **WHEN** `BotRuntime.readKnowledge`, `saveKnowledge`, or `deleteKnowledge` is called with `scope: "team"` or `scope: "member"` in PR-1
- **THEN** it throws an error instead of reading or mutating team or member knowledge

#### Scenario: PR-2 enforces hostAdminMemberIds and member evolution proposals

- **WHEN** PR-2 enables runtime ACLs with `hostAdminMemberIds` configured or a Personal Bot proposes member knowledge
- **THEN** empty `hostAdminMemberIds` permits all enabled roster members, non-empty restricts host writes to listed enabled members, Personal Bots propose only `scope="member"` for owner approval, and `host`/`team` bot proposals are rejected

### Requirement: PR-3 UI, Localization, Documentation, and Archive

PR-3 SHALL add 4-layer knowledge, `hostAdminMemberIds`, and `teamMetadata` UI in Workbench and Settings, update `client/locales/*`, `preview/showcase.ts`, `docs/guide.md`, and `docs/guide.zh-CN.md`, verify via `npm run preview:verify`, and archive `knowledge-four-layer-scopes`.

#### Scenario: PR-3 completes delivery and archives OpenSpec change

- **WHEN** PR-3 is delivered
- **THEN** UI, locales, preview showcase, and user guides reflect 4-layer knowledge scopes with zero console errors during `npm run preview:verify`, and the OpenSpec change is archived
