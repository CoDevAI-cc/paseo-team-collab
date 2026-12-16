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
