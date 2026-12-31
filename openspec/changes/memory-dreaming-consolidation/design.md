# Design: Offline Memory Dreaming Consolidation (PR-M2)

## Architecture

- `BotMemoryDreamer` runs out-of-band on `BotScheduler.onTick` (every 6h after an initial delay, right after `foldExpiredDailyMemoriesForAllBots`) for bots with `memoryPolicy.dreamingEnabled === true`, and on-demand via RPC.
- Persistence reuses the filesystem and existing SQLite tables only (`BOT_MEMORY_SCHEMA_VERSION = 18` unchanged):
  - Proposals & fingerprint state: `<botDir>/.dream-proposals/<proposalId>.json` and `<botDir>/.dream-proposals/_state.json` (`0o700` dir, `0o600` files, atomic writes via `writeFileAtomicSecure`, realpath/symlink checks via `assertRealpathInside` and `ensurePrivateDirTreeNoSymlink`).
  - Rolling retention: keep latest `20` proposal JSON files per bot.
  - Cooldown & run log: `bot_trigger_runs` with `trigger_id = "memory:dream"`.
  - Metrics & audit: `UsageLedger.recordAuditEvent` (`dream.runs`, `dream.conflicts_detected`, `dream.ops_applied`, `dream.bytes_delta`, `dream.cost_usd`, `dream.duration_ms`, `dream.hash_mismatch_or_rollback`).

## Security & Safety Boundaries

1. **Read isolation**: `memory/private/**` (case-insensitive via both `classifyMemoryRelPath` `/i` and dreamer regex), `SOUL.md`, `AGENTS.md`, `USER.md`, `profiles/**`, `.memory-snapshots/**`, and `.dream-proposals/**` are never read. `knowledge/` is read via `listAccessibleKnowledgeForBot` / `botStore.readKnowledgeDoc` strictly as read-only input.
2. **Write allowlist**: Ops must target canonical `MEMORY.md`, `memory/topics/*.md`, `memory/learned-*.md`, or `memory/anti-preferences.md`. Forbidden targets (`knowledge/**`, `memory/private/**`, `memory/daily/**`, `SOUL.md`, `AGENTS.md`, `USER.md`, `memory/MEMORY.md`, traversal) are rejected before persistence or apply.
3. **Path traversal & symlink defense**: `proposalId` must match `/^dream_[0-9]{13}_[a-f0-9]{8}$/`. Every path is verified with `normalizeArchiveMemoryRelPath`, `assertRealpathInside`, and `ensurePrivateDirTreeNoSymlink`.
4. **Prompt injection defense**: Untrusted memory and knowledge snippets are wrapped in `<untrusted_data>` delimiters with explicit instructions, run in an isolated `_dreamer` cwd with `background: true, autoArchive: true`, and parsed strictly with Zod.
5. **Secret redaction**: `redactSecrets` runs on model input, persisted proposal JSON fields, and applied output before atomic write.
6. **Non-destructive apply**: Before modifying any file, verify current SHA-256 equals `expectedSha256`, enforce `coreMemoryMaxBytes` for `MEMORY.md`, run `applyExactLiteralReplace`, save a PR-M1 snapshot via `botStore.saveMemorySnapshot` (fail-closed), write atomically, and call `memoryStore.indexMemoryDoc` to update FTS.

## Compatibility

- `BotMemoryPolicySchema` preserves runtime `.catch().default()` semantics (`dreamingEnabled: false`, `dreamingMode: "proposal"`, `dreamingCooldownHours: 24`) while keeping TypeScript output fields optional via covariant `z.ZodType` annotation so untouched `client/` and `preview/` fixtures compile cleanly.
- `BOT_LEARNING_PROMPT_VERSION` remains `4` to avoid invalidating existing prompt version checks.
- RPC names strictly match `^[a-z][a-z0-9.-]*$`:
  - `team-collab.bots.memory-dream.run`
  - `team-collab.bots.memory-dream.proposals`
  - `team-collab.bots.memory-dream.apply`
