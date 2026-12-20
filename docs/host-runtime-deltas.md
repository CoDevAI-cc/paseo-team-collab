# Host Runtime Deltas (`@getpaseo/plugin@^0.18.1` vs Paseo `0.21+`)

`devDependencies` pins public npm `@getpaseo/plugin@^0.18.1` (`@getpaseo/client@0.18.2`) so CI (`npm ci`) works without unreleased local packages. Live `0.21+` Paseo daemons expose capabilities beyond those `0.18.x` type declarations:

1. **`paseo.agents.ref(id).setMode(modeId)`**
   - `0.18.2` `PaseoAgentHandle` types omit `setMode`; `0.21+` daemons provide it at runtime.
   - Background sync guards with `typeof ref.setMode === "function"`; user-initiated permission sync must fail loudly if `setMode` is absent or all mode candidates are rejected instead of returning `{ ok: true }`.
2. **`providers.snapshot()` `.modes` & `agents.list()` `.availableModes`**
   - Runtime entries expose `modes?: Array<{ id: string; label?: string }>`: `null`/`undefined` means capability list unknown, `[]` means the provider has no dynamic modes (e.g., `pi` — omit `modeId`), and non-empty arrays must be intersected with `resolveBotAgentModeCandidates(writePolicy, availableModeIds)`.
   - Agent `currentModeId` and `model`/`provider` may live either on the top-level snapshot or inside `runtimeInfo`; always check both.
3. **`<Icon name="..." />` Runtime Whitelist**
   - Unknown Lucide names silently render nothing in native Paseo UI hosts. Reuse icon names already verified in `client/` (e.g. `Plus`, `SlidersHorizontal`, `RefreshCw`, `Settings`, `Pencil`, `Archive`, `ShieldAlert`, `Cpu`).
4. **`defineTranslations` Locale Matching (iOS `zh-Hans-CN`)**
   - `defineTranslations` enforces `Intl.getCanonicalLocales(locale)[0] === locale` and passes exact resource keys to `i18next`. Simplified Chinese clients on iOS report `zh-Hans-CN`; register `"zh"`, `"zh-CN"`, `"zh-Hans"`, and `"zh-Hans-CN"` in `client/messages.ts`.
   - Some Paseo host `addScreen` surfaces inject an `en` locale even when the app is set to Chinese. All client UI modules must route through `useTeamCollabTranslation()` (and non-React handlers through `translateWithLanguageOverride()`) in `client/messages.ts` to honor device-level `languageOverride` (`auto` | `zh-CN` | `en` in `sidebar-device-prefs`) across Modal titles and portals (enforced by `tests/sidebar-ui-i18n.test.ts`).
5. **`providers.snapshot()` Wire `compactSnapshot` & Unbounded `refresh()` / `waitForReady()`**
   - Paseo UI clients connect with `providerSnapshots: "wire"`, so `providers.snapshot()` returns `{ entries: [], compactSnapshot: { entries, thinkingSets } }`, and `providers.refresh()` defaults to a 120s wire timeout while `waitForReady()` awaits `observation.ready` before starting its timer.
   - Always read/refresh providers via `readProviderCatalogFromApi` and `extractProviderSnapshotEntries` in `shared/bot-model-picker.ts` (enforced by `tests/paseo-runtime-invariants.test.ts`), never accessing raw `snap?.entries` or calling `providers.refresh()` directly.
6. **`WorkspaceSnapshot.projectDisplayName` vs `projectName`**
   - Live Paseo `WorkspaceSnapshot` objects carry `projectDisplayName` rather than `projectName`; project allowlists and filters must check `projectDisplayName`, `projectName`, `projectId`, `workspaceDirectory`, and basename.
7. **`agent.create.before` Runtime Fields & `PluginHookAgent` Lacking `labels`**
   - `@getpaseo/plugin@0.18.1` `PluginHookAgent` contains `{ id, workspaceId, parentAgentId, provider, cwd, title, background, metadata }` and **no `labels`**. `agent.create.after` must rely on `agent.create.before` bridging validated `labels["team-collab.task-id"]` into `metadata["team-collab.task-id"]` (covered by `tests/host-payload-contracts.test.ts`).
   - Live `0.21+` `agent.create.before` requests carry runtime fields beyond `0.18.1` `.d.ts`: `labels`, `parentAgentId`, `callerAgentId`, `background`, `internal`, and `agentId`. Guardrails for managed-bot children must run before the `background === true` early return.
8. **`providers.snapshot()` `modes[].isUnattended`**
   - Live `0.21+` provider snapshots include optional boolean `isUnattended` on mode entries (e.g. `antigravity` returns `full-access: isUnattended=true`, `auto: isUnattended=false`), omitted in `@getpaseo/protocol@0.18.x`. Parse via `extractProviderModeCapabilities` in `shared/bot-model-picker.ts` and prioritize `isUnattended === true` before rank-based fallback.

## Confirmed Host Boundaries (Not Available to Plugins)

Verified missing host APIs — do not design around these without first extending `@getpaseo/plugin`:

1. **`PluginComposer` has no `@mention` / caret / prompt subscription API**
   - `PluginComposer` exposes only `insertText`, `setPrompt`, `focus`, and `metadata`. There is no caret position reader, no `onPromptChange` event listener, and no native mention completion provider. `@Bot` discovery relies on composer/panel attach controls and explicit `attach_required` tool responses (`server/bot-delegation.ts`).
2. **No plugin-accessible host `naming-manager` SDK**
   - `@getpaseo/plugin` does not expose Paseo's internal workspace/agent LLM title generator. Lightweight automatic naming (`shared/bots.ts`) runs deterministically on the first message and passively adopts `agent.title` when the host names a blank agent (`paseo.agents.ref(id).setTitle(...)` where supported).
3. **Local-only `paseo.agents.ref(agentId)` handles**
   - `paseo.agents.ref(agentId)` addresses agents running on the current daemon host only; cross-host delegation is not supported via direct `agents.ref()`.
4. **Embedded `<AgentChat>` does not render the Composer Pill Bar**
   - `<AgentChat agentId={id} />` accepts only `agentId` and `composer?: false | { controls?: "all" | "none"; placeholder?: string }` (timeline and composer sit inside a host-owned boundary). Built-in pills and sibling plugin `addComposerPillItem`/`addComposerPill` entries mount only on visible native Agent tabs, so plugins cannot render or inject the pill bar inside embedded bot workbench views—use native tab jump (`navigation.openAgent`) when full native pills are needed.
