# Spec Delta: result-settlement

## Purpose

Collapse scattered result-summary precedence rules, redaction steps, and hardcoded truncation caps (`240`/`6000`/`2000`/`1200`/`140`) into one pure shared module (`shared/result-settlement.ts`) plus a thin server overflow store (`server/result-overflow-store.ts`), fixing the 240-character Markdown-stripping dispatch bug while keeping `bots.sqlite` at schema version `15`.

## ADDED Requirements

### Requirement: Single Canonical Result Text Precedence

`shared/result-settlement.ts` SHALL define a single canonical precedence resolver (`resolveResultText`) ordering `assistantText` strictly above `resultText`, `resultSummary`, and `errorMessage` (unless `preferError: true` is explicitly passed for failed runs). All turn-end downstream consumers in `index.server.ts` SHALL reuse this resolver instead of inline `||` chains.

#### Scenario: Dispatched agent and escalation outcomes prefer full assistantText over 240-char preview

- **WHEN** `extractTurnArtifacts` produces both a full Markdown `assistantText` longer than 240 characters and a 240-character plain-text `resultSummary`
- **THEN** `resolveResultText(artifacts)` returns the full `assistantText` with Markdown intact (headings, lists, code fences, bold text), and `handleDispatchedAgentTurnAfter` / `handleOuterTaskTurnOutcome` receive that full text rather than the truncated preview

#### Scenario: Failed run with preferError picks errorMessage first

- **WHEN** `resolveResultText({ assistantText: "partial", errorMessage: "boom" }, { preferError: true })` is called
- **THEN** it returns `"boom"`

### Requirement: Centralized Named Surface Limits and Markdown Preservation

All result-summary length caps across `shared/turn-classifier.ts`, `server/bot-runtime.ts`, `server/bot-delegation.ts`, and `server/bot-memory.ts` SHALL reference `RESULT_SURFACE_LIMITS` exported from `shared/result-settlement.ts` rather than inline numeric literals (`240`/`6000`/`2000`/`1200`/`140`). Non-preview surfaces (`delegationSummary`, `dispatchRecordSummary`, `dispatchCallbackSummary`) SHALL preserve Markdown formatting.

#### Scenario: Compact preview stays 240 plain-text while delegation and dispatch preserve Markdown

- **WHEN** Markdown text containing headings, lists, and fenced code blocks is formatted for `turnPreview` vs `delegationSummary`, `dispatchRecordSummary`, and `dispatchCallbackSummary`
- **THEN** `turnPreview` strips Markdown and caps at `240` code points (preserving `usage.sqlite` compatibility), while `delegationSummary` (`6000`), `dispatchRecordSummary` (`2000`), and `dispatchCallbackSummary` (`1200`) keep Markdown intact

### Requirement: Mandatory Full-Text Secret Redaction Before Truncation or Overflow Write

`settleResultText` and `settleDelegationResultWithOverflow` SHALL apply `redactSecrets` to the entire input text before measuring length, truncating, hashing, or writing an overflow file. `BotMemoryStore.updateBotDispatchStatus` SHALL redact before slicing to `dispatchRecordSummary`.

#### Scenario: Secret past character 6000 is redacted in both summary and overflow file

- **WHEN** a delegation result exceeds `6000` characters and contains secrets in both the prefix and past character `6000`
- **THEN** neither the persisted `result_summary` nor the written overflow file contains any plaintext secret

### Requirement: Delegation Overflow Persistence and Round-Trip Pointer

When a redacted delegation result exceeds `6000` characters, `server/result-overflow-store.ts` SHALL persist the full redacted text under `<overflowDir>/<safeScopeKey>-<hash8>.md` (`0o700` dir, `0o600` file, atomic rename) and append a parseable pointer within the `6000`-char `result_summary`. `readResultOverflow` SHALL reject traversal and symlinks, and write failures SHALL degrade safely without throwing.

#### Scenario: Overflow round-trip stays within 6000 chars and recovers full redacted content

- **WHEN** a redacted delegation result of length `> 6000` is settled with a valid `overflowDir`
- **THEN** the returned `result_summary` has length `<= 6000`, ends with a parseable `result-overflow/<fileName>` pointer, directory permissions are `0o700`, file permissions are `0o600`, and `readResultOverflow(overflowDir, summary)` returns the exact full redacted content

#### Scenario: Review verdict line beyond 6000 chars is still parsed

- **WHEN** a completed review delegation produces `> 6000` characters ending with `VERDICT: APPROVE`
- **THEN** verdict parsing runs on the full redacted text before truncation and records `approve`

#### Scenario: Path traversal and write failures fail safely

- **WHEN** `readResultOverflow` is given `../secret.md`, `/etc/passwd`, or a symlink name, or `writeResultOverflow` targets an unwritable path
- **THEN** `readResultOverflow` returns `null`, and `settleDelegationResultWithOverflow` returns a safe truncated string (`<= 6000`) with `overflowDegraded: true` and does not throw

### Requirement: Zero Schema Changes and Hermes Compatibility

PR-A SHALL NOT modify any SQLite table schema or bump `bots.sqlite` `PRAGMA user_version` (remains `15`). `shared/result-settlement.ts` SHALL contain zero `node:*` imports and zero deferred closures inside `for`, `for...of`, `for await...of`, or `for...in` loops.

#### Scenario: Database version stays v15 with no new columns

- **WHEN** `BotMemoryStore` initializes a fresh database after PR-A
- **THEN** `PRAGMA user_version` equals `15` and `bot_delegations` / `bot_dispatches` schemas are unchanged
