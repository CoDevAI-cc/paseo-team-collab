# Review Standards (`code-reviewer` Only)

Consult this checklist during code review, after automated checks (`npm run lint`, `typecheck`, `format:check`, tests) enforce syntax and mechanical rules. Every change must satisfy all 6 judgment criteria:

1. **Async Race & Stale Response Guard**
   - Async UI fetches, provider/model switches, MCP probes, and text optimizers must guard state updates with monotonic request sequence IDs or abort/cancellation checks so slow responses from a previous context/host never overwrite newer state or leave busy flags stuck after close/error.
   - UI-blocking host SDK calls (`providers.refresh`, `waitForReady`, `listModels`, etc.) must enforce bounded client timeouts and clear timers in `finally` rather than inheriting 90s–120s wire defaults.
   - When a mutation (`updateBot`, mode sync, rollover) triggers side effects read back immediately by callers, await bounded settlement before building the returned snapshot.

2. **Request-Level Atomic Authorization**
   - Verify `assertCanEdit` / scope / team-ownership checks run before **every** persisted state mutation (renames, archives, mode syncs, cross-host actions, brain/digest writes) so partial writes never land before a trailing guard rejects.
   - Read-only viewers must not see interactive triggers for actions the backend rejects.

3. **Explicit Failure, Pagination & Retry Completeness**
   - Never return `{ ok: true }` or trigger success toasts when the requested operation was skipped or unsupported (e.g. missing host capability or rejected provider modes); fail loudly or return an explicit status branch.
   - Every Paseo agent/workspace list scan must handle `pageInfo.hasNextPage` / `endCursor` pagination; deferred retries and reload queues must preserve retry state on failure and honor `backgroundWork` guards.
   - Client `add*` UI contribution IDs must match `/^[a-z][a-z0-9-]*$/` (no dots or underscores, unlike RPC names `/^[a-z][a-z0-9._-]*$/`; only `addAction`/`addKeybinding` allow dotted bare IDs) — any violation rolls back the entire client plugin UI registration silently. Client entry tests must use `createStrictPluginClientContext` rather than loose `vi.fn()` stubs.

4. **Preserve User State & Explicit Field Clears**
   - Never silently downgrade or overwrite user-chosen settings (manually elevated session `full-access`/`bypass_permissions`, `plan` mode, attachment `approver` role, or custom/legacy model configs) during policy sync or host/mode transitions.
   - Key modal/editor form-initialization effects by open session identity (`edit:<hostId>:<botId>` / `create:<template>`) so background store/host-list snapshot updates never wipe open user drafts.
   - Clearing persisted optional fields (`model`, `thinkingOptionId`, optional metadata) must transmit explicit `null` rather than omitting keys that PATCH handlers interpret as "keep existing".

5. **Visual Layout & State Orthogonality (UI Changes)**
   - Review changes touching `client/` layout, badges, or theme styles against real viewport renders (`npm run preview:verify` — 280px narrow sidebar Dark/Light + Workbench) to catch overlapping badges, clipped tiles, micro-typography, and contrast collisions that unit tests miss.
   - Keep visual channels orthogonal (selection state, runtime status rings, unread/danger counts, and hover actions must not compete for the same border/corner slot).

6. **Hermes Loop-Closure Safety (Client Bundle)**
   - In client-bundled code (`client/`, `shared/`, `index.client.tsx`), never create deferred closures (JSX event callbacks like `onPress`/`onChange`/`onXxx`, `.then(...)`/async callbacks, `setTimeout`/`setInterval`, or event subscriptions) inside `for`, `for...of`, `for await...of`, or `for...in` loop bodies.
   - Paseo mobile (React Native 0.86.3 / Hermes) disables `ES6BlockScoping` by default, and plugin `clientBundle` artifacts are compiled by esbuild and evaluated directly via `new Function` on the client — bypassing Babel's `_loop` scope rewrite — so loop variables share a single environment slot and deferred closures observe the final iteration's value.
   - Use per-iteration function scopes instead (`.forEach(...)`, `.map(...)`, or an extracted per-iteration helper function). Regression guards live in `tests/sidebar-mobile-group-toggle.test.tsx`.
