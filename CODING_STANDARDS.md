# Review Standards (`code-reviewer` Only)

Consult this checklist during code review, after automated checks (`npm run lint`, `typecheck`, `format:check`, tests) enforce syntax and mechanical rules. Every change must satisfy all 4 judgment criteria:

1. **Async Race & Stale Response Guard**
   - Async UI fetches, provider/model switches, MCP probes, and text optimizers must guard state updates with monotonic request sequence IDs or abort/cancellation checks so slow responses from a previous context/host never overwrite newer state or leave busy flags stuck after close/error.
   - When a mutation (`updateBot`, mode sync, rollover) triggers side effects read back immediately by callers, await bounded settlement before building the returned snapshot.

2. **Request-Level Atomic Authorization**
   - Verify `assertCanEdit` / scope / team-ownership checks run before **every** persisted state mutation (renames, archives, mode syncs, cross-host actions, brain/digest writes) so partial writes never land before a trailing guard rejects.
   - Read-only viewers must not see interactive triggers for actions the backend rejects.

3. **Explicit Failure, Pagination & Retry Completeness**
   - Never return `{ ok: true }` or trigger success toasts when the requested operation was skipped or unsupported (e.g. missing host capability or rejected provider modes); fail loudly or return an explicit status branch.
   - Every Paseo agent/workspace list scan must handle `pageInfo.hasNextPage` / `endCursor` pagination; deferred retries and reload queues must preserve retry state on failure and honor `backgroundWork` guards.

4. **Preserve User State & Explicit Field Clears**
   - Never silently downgrade or overwrite user-chosen settings (manually elevated session `full-access`/`bypass_permissions`, `plan` mode, attachment `approver` role, or custom/legacy model configs) during policy sync or host/mode transitions.
   - Clearing persisted optional fields (`model`, `thinkingOptionId`, optional metadata) must transmit explicit `null` rather than omitting keys that PATCH handlers interpret as "keep existing".
