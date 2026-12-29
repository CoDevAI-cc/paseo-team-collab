# Spec Delta: dispatch-routing-and-reload-recovery

## Purpose

Unify routing, concurrency slot accounting, and cross-provider relay execution into `server/routing-execution-kernel.ts`, extract `bot_dispatch_agent` and its first-byte timeout watchdog into `server/dispatch-executor.ts` (eliminating 39-parameter forwarding), add SQLite-backed callback retry and reload recovery for `bot_dispatches` alongside `bot_delegations` (`bots.sqlite` `user_version` 16 -> 17 with nullable/default columns only), and prevent false close/archive interruptions in `handleDispatchedAgentClosedOrArchived`.

## ADDED Requirements

### Requirement: Persistent Dispatch Callback Recovery Across Transport Closed Reloads

`OneShotDeliveryGate` and `CallbackDeliveryChannel` SHALL persist and retry `bot_dispatches` terminal callbacks (`notify_on_complete = 1`) via five nullable/default columns at `bots.sqlite` `user_version = 17`. Transient failures including `Transport closed` SHALL release `callback_delivered = 0` for backoff and startup recovery, invoking `onUnavailable` only on permanent failure, `24h` TTL expiry, or `5`-attempt exhaustion.

#### Scenario: Transport closed during dispatch callback recovers on reload with zero duplicate wakeups

- **WHEN** a dispatched agent completes its turn and `sendAutomatedMessage` fails with `Transport closed` during plugin reload
- **THEN** `releaseBotDispatchDeliveryForRetry` resets `callback_delivered` to `0` with `callback_retryability = 'retryable'` and `callback_attempts = 1`, `dispatchWakeupHooks.onUnavailable` is NOT called, and when the reloaded instance initializes with an available `paseo` handle, startup reconciliation claims and delivers the `[Dispatched Agent Result]` callback exactly once (`callback_delivered = 1`, zero duplicate sends even under concurrent sweep and timer ticks)

#### Scenario: Permanent callback failure or 24h TTL expiry stops retrying and settles parent delegation

- **WHEN** a persisted undelivered dispatch callback targets an archived source thread, exceeds `5` attempts, or has `completed_at` older than `24h`
- **THEN** the channel records `callback_retryability = 'permanent'`, stops scheduling further retries, and invokes `dispatchWakeupHooks.onUnavailable` once

#### Scenario: Sync delegation waiter degrades safely to async callback on reload or abort

- **WHEN** a caller waits in `team_bot_delegate(mode="sync")` and the plugin disposes for hot reload or the caller signal aborts before or during terminal settlement
- **THEN** `BotDelegationCoordinator` persists `sync_fallback = 1` on the delegation record, refuses to consume `claimDelegationDelivery` into an aborted or disposed `syncWaiter`, and delivers the terminal result through the persistent `CallbackDeliveryChannel`

#### Scenario: Forward-compatible v17 migration preserves rollback safety for v16 readers

- **WHEN** `BotMemoryStore` migrates an existing v16 `bots.sqlite` database to `user_version = 17`
- **THEN** only the five nullable/default columns and partial index `idx_bot_dispatches_pending_callback` are added to `bot_dispatches`, `shared/settings.ts` remains at `version: 1`, and legacy v16 `INSERT`/`SELECT` statements continue operating without error

### Requirement: Dispatched Agent Close and Archive False-Interruption Guard

`handleDispatchedAgentClosedOrArchived` SHALL serialize per-agent settlement with `handleDispatchedAgentTurnAfter` under a per-agent lock and take an explicit `reason` (`"close" | "archive" | "sweep_missing" | "sweep_closed"`). It SHALL NOT mark a running dispatch `closed` when the agent is in cross-provider relay, has in-flight `agent.turn.after` settlement, is paused on `asks_user`, hits a non-archived idle close, or already has a completed turn in its timeline.

#### Scenario: Concurrent close or archive waits for in-flight turn settlement and preserves real result

- **WHEN** `agent.turn.after` is still executing asynchronously for a dispatched agent and `agent.close.after` or `agent.archive.after` fires concurrently
- **THEN** `handleDispatchedAgentClosedOrArchived` awaits the bounded in-flight `turn.after` settlement under the per-agent lock, observes the dispatch is already `completed`, and emits zero `[Dispatched Agent Closed]` callbacks

#### Scenario: Non-archived idle runtime close and asks_user pause never trigger false interruption

- **WHEN** a dispatched agent enters `asks_user` pause (`onPaused`) or triggers `agent.close.after` while `!archivedAt`
- **THEN** the dispatch remains active without transitioning to `closed` and zero `[Dispatched Agent Closed]` callbacks are sent

#### Scenario: Archive immediately after completed turn recovers completion instead of false closed

- **WHEN** `agent.archive.after` or `sweep_missing` runs before `agent.turn.after` settled a dispatch, and the agent's latest timeline contains a completed assistant turn matching the dispatch
- **THEN** the runtime settles the dispatch via `handleDispatchedAgentTurnAfter` as `completed` with the recovered summary instead of marking it `closed`

#### Scenario: In-flight cross-provider relay suppresses close/archive interruption on superseded agent

- **WHEN** `routingFailover.isRelayInFlight(buildChildRelayKey(agentId))` is `true` while a successor agent is being created and the previous agent emits `close` or `archive`
- **THEN** `handleDispatchedAgentClosedOrArchived` skips marking the old dispatch as `closed`, letting the relay kernel supersede it cleanly

### Requirement: Unified Routing, Concurrency Slot, and Relay Execution Kernel

`server/routing-execution-kernel.ts` SHALL centralize the nine-step routed creation and relay pipeline for managed threads and dispatched child agents (re-entry and depth checks, `ModelRouter.resolve`, dual-layer concurrency slot lifecycle, `modeCandidates` fallback, retryable circuit-breaking, post-success superseding, routing registration, caller commit hook, and watchdog arming) while preserving all Wave 0 `#138` guardrails with zero regression.

#### Scenario: Concurrency slot is always transferred on success and released on every failure path

- **WHEN** `RoutingExecutionKernel.executeRoutedCreate` acquires a concurrency reservation for a candidate provider and `createAgent` either succeeds or throws an error across `modeCandidates`
- **THEN** on success the reservation is transferred atomically to the created `agent.id` and on failure the reservation is released in `finally` with zero leaked concurrency counts

#### Scenario: Wave 0 #138 guardrails hold identically through the execution kernel

- **WHEN** a turn aborts on tool-call hard breaker, a loop hits `loop:pingpong`, an escalation resolves to the same model, a `review` stage encounters an unavailable planned model, or a `readonly` dispatched child relays to a fallback provider
- **THEN** the hard breaker abort never opens the provider circuit breaker or triggers relay, `loop:pingpong` triggers escalation while `same_model_noop` skips no-op switches, `review` re-anchors `plannedProvider` without bogus fallback alerts, and the relayed child preserves `readonly: true` in its budget system prompt and labels

### Requirement: Extracted Dispatch Executor Without 39-Parameter Watch Forwarding

`server/dispatch-executor.ts` SHALL own `bot_dispatch_agent` (`action="send"` and `action="create"`) and its first-byte timeout watchdog failover using `RoutingExecutionKernel`, reducing `server/bot-tools.ts` to a thin tool adapter and removing `DispatchFirstByteWatchParams` and top-level `armDispatchFirstByteWatch`.

#### Scenario: First-byte timeout failover hops cleanly using structured session and attempt state

- **WHEN** a dispatched child agent created via `DispatchExecutor.executeCreate` produces no progress before `firstByteTimeoutSec`
- **THEN** `DispatchExecutor` records a timeout failure on the circuit breaker, relays via `RoutingExecutionKernel.executeRoutedCreate` using only `(session, attempt, paseo)` without forwarding infrastructure dependencies across 39 flat fields, supersedes the stalled agent only after the successor is created, links the successor to the original `taskId`, and re-arms the watch while `hop < MAX_DISPATCH_FAILOVER_HOPS`

#### Scenario: Send validation and unattended child mode guard behave identically in DispatchExecutor

- **WHEN** `bot_dispatch_agent(action="send")` targets an archived, missing, or unverifiable agent, or `action="create"` requests an interactive mode on an unattended child without `allowInteractiveMode: true`
- **THEN** `DispatchExecutor` returns explicit structured errors (`agent_archived`, `agent_not_found`, `agent_unavailable`) for `send` and preserves `coerce`/`block`/`warn` (`default_selected` vs `coerced`) audit semantics for `create`
