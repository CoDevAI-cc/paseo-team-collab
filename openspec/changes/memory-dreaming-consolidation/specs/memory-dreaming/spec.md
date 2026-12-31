## ADDED Requirements

### Requirement: Backward-Compatible Dreaming Policy Configuration

`BotMemoryPolicySchema` SHALL include `dreamingEnabled` (default `false`), `dreamingMode` (`"proposal" | "auto_apply"`, default `"proposal"`), and `dreamingCooldownHours` (integer `6..168`, default `24`) with `.catch().default()` fallbacks, without bumping settings `version: 1` or `bots.sqlite` schema version `18`.

#### Scenario: Legacy BotDefinition deserialization

- **WHEN** a legacy `BotDefinition` JSON omitting dreaming policy fields is parsed
- **THEN** `memoryPolicy` resolves to `dreamingEnabled: false`, `dreamingMode: "proposal"`, and `dreamingCooldownHours: 24`.

### Requirement: Case-Insensitive Private Memory Classification

`classifyMemoryRelPath` SHALL match `memory/private/<ownerId>/...md` case-insensitively and normalize `ownerMemberId` to lowercase, rejecting `.` and `..` as owner segments.

#### Scenario: Mixed-case private path on case-insensitive filesystems

- **WHEN** `classifyMemoryRelPath("memory/Private/Alice/prefs.md")` or `classifyMemoryRelPath("MEMORY/PRIVATE/bob/note.md")` is called
- **THEN** it returns `scope: "private"` with lowercased `ownerMemberId` (`"alice"` / `"bob"`).

### Requirement: Safe Offline Dreaming Execution

`BotMemoryDreamer` SHALL hard-exclude `memory/private/**` (case-insensitive) and protected persona/profile files from reads, treat `knowledge/` as read-only input, enforce 0-token fingerprinting, cooldown, quiet hours, budget guardrails, concurrency = 1, writable-path allowlists, and bidirectional `redactSecrets`.

#### Scenario: Unchanged content skips model invocation

- **WHEN** a dreaming run completes successfully and a subsequent run scans identical file contents
- **THEN** the second run returns `skipped_unchanged` with 0 model calls.

#### Scenario: Forbidden target path is rejected

- **WHEN** the model returns an op targeting `knowledge/**`, `memory/private/**`, `memory/daily/**`, or `SOUL.md`
- **THEN** the op is rejected and never persisted in executable `ops` or written to disk.

### Requirement: Isolated Proposal Storage and Atomic Apply

Proposals SHALL be stored under `<botDir>/.dream-proposals/` (`0o700`/`0o600`, rolling cap 20) outside `memory/`, excluded from FTS and `bot_evolution_proposals`. Applying ops SHALL verify `expectedSha256`, save a PR-M1 snapshot before atomic write (fail-closed), and refresh SQLite FTS.

#### Scenario: Apply verifies SHA-256, creates snapshot, and updates FTS

- **WHEN** a valid proposal is applied in `applyProposal` or `auto_apply` mode
- **THEN** the dreamer verifies current file SHA-256 equals `expectedSha256`, saves a backup under `.memory-snapshots/` before atomic write, and calls `indexMemoryDoc` to keep SQLite FTS synchronized.
