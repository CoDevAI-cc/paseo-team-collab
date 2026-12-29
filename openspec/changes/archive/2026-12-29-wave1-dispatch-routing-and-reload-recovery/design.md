# 技术设计：Wave 1 Group 3 — 路由/派发执行内核、热重载回调恢复与假中断护栏

## 1. 现状核验清单（基于 `main @ edde358` 源码实证）

### 1.1 C5：路由、并发槽位与接力的 4 处分散编排

当前仓库在 `server/bot-runtime.ts`（12,060 行）与 `server/bot-tools.ts`（5,551 行）中分散了 4 套同构的 9 步执行编排：

| 位置                              | 职责                                                                                          | 代码跨度 | 存在问题                                                                                                                                                     |
| :-------------------------------- | :-------------------------------------------------------------------------------------------- | :------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server/bot-runtime.ts:1399-1740` | `createManagedThreadAgent`（`routingOverride` + 3-hop 路由建托管线程）                        | 342 行   | 手写 `pending:managed:*` 预占、`modeCandidates` 循环、槽位转移/释放与失败熔断                                                                                |
| `server/bot-runtime.ts:7470-7956` | `maybeWatchThreadFirstByte` + `collectTaskContextForRelay` + `rolloverThreadForProviderRelay` | 487 行   | 跨 Provider 线程滚动接力内联在 `BotRuntime` 大类中                                                                                                           |
| `server/bot-runtime.ts:7958-8485` | `relayDispatchedChildAgent`                                                                   | 528 行   | 与 `bot-tools.ts` 的 `armDispatchFirstByteWatch` 重复实现子 Agent 接力；`server/bot-runtime.ts:8265` 调 `appendToolCallBudgetSystemPrompt` 时漏传 `readonly` |
| `server/bot-runtime.ts:8487-8955` | `switchAgentModelTier`                                                                        | 469 行   | 同 Provider 原地切换与跨 Provider rollover/relay 分发耦合在 `BotRuntime`                                                                                     |

**Wave 0 `#138` 护栏坐标（收口后必须零回退）**：

- **硬熔断解耦**：`server/agent-turn-after.ts:1059-1155`，命中预算硬熔断（`hardBreakerAbortReason`）时强制 `outcomeKind = "canceled"` 且 `relayedAfterTurn = false`，禁止打开熔断器或触发接力；`readonly` 由 `metaReadonly || registryReadonly || labelReadonly` 三源合并。
- **`loop:pingpong` 与 `same_model_noop`**：`server/routing-escalation.ts:37,86` 仅匹配 `loop:contract` / `loop:repeat` / `loop:pingpong`（排除 `stuck:*`）；`:718-730` 在目标模型等于当前模型时返回 `same_model_noop`。
- **`review` 升档不误报回退**：`server/model-router.ts:1993-2024`，当 Stage 2 因宿主机未提供某模型而淘汰非 override 的 `plannedProvider` 时，自动重锚至首个可用候选，防止伪 `fallbackUsed` 告警。
- **显式 Bot 模型优先**：`server/bot-runtime.ts:1590-1610`，无 `defaultPresetId` 时 `manual`/`delegation` 线程在 `hop === 0` 优先沿用 Bot 显式 `provider/model`，`hop > 0` 仍可故障转移。
- **`send` 存在性与默认 `modeId` 护栏**：`server/bot-tools.ts:1933-1975`（区分 `agent_not_found`/`agent_unavailable`/`agent_archived`）与 `:2342-2360`（区分 `default_selected` 与 `coerced`）。

### 1.2 C6：`bot_dispatch_agent` 与 `armDispatchFirstByteWatch` 的 39 字段透传

- `server/bot-tools.ts:1838-2715`：`bot_dispatch_agent` 单工具 `execute` 达 877 行，包含完整的 `send` 队列派发与 `create` 多 hop 故障转移创建流程。
- `server/bot-tools.ts:442-498`：`DispatchFirstByteWatchParams` 实测共有 **39 个平铺字段**（俗称 38 参数透传，Wave 0 迭代后增至 39 个），并在 `:500-915`（416 行）与 `:2649-2696` 递归透传：
  - **尝试态与路由上下文（10）**：`watchedAgentId`, `currentProvider`, `plannedProvider`, `triedProviders`, `hop`, `timeoutSec`, `dispatchId`, `taskId`, `workspaceId`, `cwd`
  - **调用入参与护栏参数（20）**：`sourceThreadId`, `prompt`, `systemPrompt`, `labels`, `modeId`, `thinkingOptionId`, `allowInteractiveMode`, `profile`, `risk`, `targetPaths`, `producerProvider`, `producerFamily`, `readonly`, `leaf`, `lazyToolConfig`, `requiredCaps`, `title`, `notifyOnComplete`, `fallbackBotProvider`, `hostId`
  - **运行时依赖与句柄（9）**：`wsRef`, `paseo`, `getLiveBot`, `activeModelRouter`, `activeCircuitBreaker`, `routingFailover`, `memoryStore`, `usageLedger`, `botTaskService`

### 1.3 热重载 `Transport closed` 回调丢失点

代码核验定位到 4 处内存/持久化缺口：

| 缺口                                                       | 真实代码坐标                                                                                                                                                                                                                                           | 触发热重载 `Transport closed` 时的表现                                                                                                                                                                                                                                     |
| :--------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **G1：`bot_dispatches` 回调先认领且无重试通道**            | `server/bot-runtime.ts:9473-9567`、`9652-9730`；`server/delivery-gate.ts:65-75`                                                                                                                                                                        | 先调用 `claimBotDispatchDelivery` 置 `callback_delivered = 1`，随后 `sendAutomatedMessage` 抛 `Transport closed` 时未释放 `callback_delivered = 0`，也没有重试队列或启动重投；更会立刻调用 `dispatchWakeupHooks.onUnavailable` 导致父委派被误判 `failed`。                 |
| **G2：`syncWaiters` 卸载未落盘降级标记**                   | `server/bot-delegation.ts:223,1912-1962,3726-3748,4564-4570`                                                                                                                                                                                           | `syncWaiters` 仅存内存。`dispose()` 时仅 `clearTimeout` + `clear()`，未写 `sync_fallback = 1`；若终态在 `signal.aborted`/`dispose` 窄窗口内命中 `waiter.resolve`，会先 `claimDelegationDelivery = 1` 再往已断开 transport 返回工具结果，调用方收不到且重启不重投。         |
| **G3：`CallbackDeliveryChannel` 仅覆盖 `bot_delegations`** | `server/callback-delivery-channel.ts:435-792`；`index.server.ts:524-529,1381`                                                                                                                                                                          | `bot_delegations` 已有 v16 离散重试列、结构化探针与独立退避定时器（`30s/60s/180s/600s`），但 `bot_dispatches` 完全未接入；此外 `CallbackDeliveryChannel` 对 `Transport closed` 未做短路瞬态识别（会白等 2s `ref.refresh()` 超时），且 `dispose()` 未拦截正在发起的新投递。 |
| **G4：其余仅存内存运行态**                                 | `server/bot-delegation.ts:225-245`（`pendingWakeupDispatchIdsByThread`、`pendingDispatchByAgentId`、`turnOwnerByAgentId`、`activePlanGatesByRequestId`）；`server/routing-failover.ts:1256-1265`（`watches`、`inFlightRelays`、`activeSlotByAgentId`） | 重载后清空。`bot_delegations` 的挂起/孤儿恢复已由 `sweepActiveDelegations` 兜底，但 `bot_dispatches` 缺少与重启前终态未投递行对接的启动恢复步骤。                                                                                                                          |

### 1.4 `handleDispatchedAgentClosedOrArchived` 完整调用面与竞态分析

经全局检索，`handleDispatchedAgentClosedOrArchived` 仅有 **4 个调用点**：

1. `index.server.ts:4538`：`agent.close.after` 钩子（`void Promise.allSettled([...])` 异步并发）。
2. `index.server.ts:4564`：`agent.archive.after` 钩子（`void Promise.allSettled([...])` 异步并发）。
3. `server/bot-delegation.ts:3029`：`sweepActiveDelegations` Step A，当 `!liveTarget || liveTarget.archivedAt || liveTarget.status === "closed"` 时触发。
4. `server/bot-runtime.ts:9886`：`sweepOrphanRunningDispatches`，当 `!liveTarget || liveTarget.archivedAt || liveTarget.status === "closed"` 时触发。

**代码实证的 5 条假中断根因**：

1. **将 idle runtime close 当作中断（实证）**：`bot-delegation.ts:4520-4522` 与 `:3098-3103` 已证实 Paseo 中 `status === "closed"` / `agent.close.after` 包含进程空闲休眠/连接释放，并非归档或任务取消；但 `index.server.ts:4538` 与两处 sweep 均无条件将其标为 `closed` 并发送 `[Dispatched Agent Closed]`。
2. **`agent.close.after` / `agent.archive.after` 与 `agent.turn.after` 并发竞态（实证）**：`handleAgentTurnAfter` 需串行 `await` `handle.refresh()`、`fetchTimelineForTurn()`、overflow 落盘、`recordTurnEnd()` 后才调用 `handleDispatchedAgentTurnAfter`；而 `close`/`archive` 钩子不等待在途 `turn.after` 结算，直接抢先将 `bot_dispatches.status` 改为 `closed` 并抢占 `claimBotDispatchDelivery`，导致随后完成的 `handleDispatchedAgentTurnAfter` 查不到 `running` 行而静默丢弃真正结果。
3. **`asks_user` 暂停等待态被误杀（实证）**：`server/bot-runtime.ts:9399-9411`（`#138`）在 `asks_user` 时刻意保持 `bot_dispatches.status = 'running'` 并调 `onPaused` 将父委派置 `needs_input`；若子 Agent 等待回复期间触发 idle close 或 60s sweep 扫到 `status === "closed"`，立即被误判中断。
4. **跨 Provider 接力在途窗口被外部归档/关闭抢跑（实证）**：`routingFailover.tryBeginRelay(buildChildRelayKey(agentId))` 期间正在创建继任 Agent（旧 dispatch 尚未 `aborted`），`handleDispatchedAgentClosedOrArchived` 未检查 `isRelayInFlight`，若旧 Agent 提前收到 `close`/`archive` 会发送假中断，造成父 Bot 同时收到假中断和继任结果。
5. **无末回合完成证据回查（实证）**：即使子 Agent 确实在 `turn.after` 触发前就被迅速归档，`handleDispatchedAgentClosedOrArchived` 未回查最新 timeline 是否已有已完成输出，直接一刀切上报“未完成即关闭”。

**需线上日志复核项（待核实假设，不作已证实前提）**：

- Paseo 宿主在正常 turn 结束后触发 `agent.close.after` 的真实事件到达顺序与乱序时间差（P95/P99），用于校验宽限等待上限（默认先设 `3_000ms`）。
- Wave 0 线上实际假中断案例中，来自 `agent.close.after`（idle close）与来自主动 `archive_agent` 触发 `agent.archive.after` 的比例分布。
- 子 Agent 在 `asks_user` 后进入 idle close 时，`ref.refresh()` 返回快照中的 `status` 与末回合 timeline 结构细节。

---

## 2. 模块 Seam 边界与最小 TypeScript 接口签名草案

```mermaid
flowchart LR
  BT["server/bot-tools.ts<br/>(薄 adapter)"] --> DE["server/dispatch-executor.ts<br/>(C6 派发深模块)"]
  BR["server/bot-runtime.ts<br/>(Bot 生命周期与消息面)"] --> RK["server/routing-execution-kernel.ts<br/>(C5 路由/槽位/接力深模块)"]
  DE --> RK
  RK --> MR["server/model-router.ts"]
  RK --> RF["server/routing-failover.ts"]
  IS["index.server.ts<br/>(Hooks)"] --> SG["server/dispatch-settlement-guard.ts<br/>(假中断护栏与 Per-Agent 互斥)"]
  SG --> BR
  BR --> DC["server/callback-delivery-channel.ts<br/>(统一委派+派发回调恢复通道)"]
  BD["server/bot-delegation.ts"] --> DC
  DC --> DG["server/delivery-gate.ts<br/>(bots.sqlite v17 原子门禁)"]
```

### 2.1 C5 路由/并发槽位/接力执行内核：`server/routing-execution-kernel.ts`

统一收口 9 步时序：防重入与深度检查 → 路由解析 → 槽位预占 → `modeCandidates` 循环建 Agent 与槽位转移/释放 → 失败分类与熔断 → 成功后替换旧会话 → 运行态登记 → 调用方业务提交钩子 → 审计与首字节看门狗续挂。

```ts
export interface RoutingExecutionKernelDeps {
  readonly modelRouter: ModelRouter;
  readonly routingFailover: RoutingFailoverManager;
  readonly memoryStore: BotMemoryStore;
  readonly usageLedger?: UsageLedger;
  readonly botTaskService?: Pick<
    BotTaskService,
    "beginPluginDispatchCreate" | "endPluginDispatchCreate"
  >;
  readonly getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
  readonly getHostId: () => string;
  readonly now?: () => number;
}

export interface RoutedCreateAttemptContext {
  readonly hop: number;
  readonly plannedProvider: string;
  readonly actualProvider: string;
  readonly decision: AgentRoutingMetadata;
  readonly adapted: ProviderParamAdaptResult;
  readonly modeCandidates: readonly (string | undefined)[];
  readonly thinkingOptionId: string | undefined;
  readonly failoverReason: string | null;
}

export interface ExecuteRoutedCreateInput<THandle extends { id: string }> {
  readonly bot: BotDefinition;
  readonly paseo: PaseoApi;
  readonly scope: "managed_thread" | "dispatched_child";
  readonly reservationPrefix: "managed" | "dispatch" | "relay" | "watch";
  readonly maxHops: number;
  readonly initialHop?: number;
  readonly initialTriedProviders?: readonly string[];
  readonly plannedProviderOverride?: string | null;
  readonly enforceConcurrencyLimit?: boolean;
  readonly resolveRoute: (ctx: {
    hop: number;
    triedProviders: readonly string[];
    plannedProvider: string | null;
  }) => Promise<ModelRouteResult>;
  readonly resolveModeCandidates?: (
    routeRes: Extract<ModelRouteResult, { ok: true }>,
  ) => Promise<readonly (string | undefined)[]>;
  readonly createAgent: (
    attempt: RoutedCreateAttemptContext,
    candidateMode: string | undefined,
    attemptDecision: AgentRoutingMetadata,
  ) => Promise<THandle>;
  readonly beforeCreateWorkspaceId?: string | null;
  readonly onRouteExhausted?: (ctx: {
    plannedProvider: string | null;
    triedProviders: readonly string[];
    failoverHops: number;
    reason: string;
    message: string;
  }) => void;
}

export type ExecuteRoutedCreateResult<THandle extends { id: string }> =
  | {
      readonly ok: true;
      readonly handle: THandle;
      readonly decision: AgentRoutingMetadata;
      readonly appliedMode: string | undefined;
      readonly hop: number;
      readonly triedProviders: readonly string[];
      readonly failoverReason: string | null;
      readonly modeGuard: UnattendedChildModeGuardResult;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly message: string;
      readonly triedProviders: readonly string[];
      readonly modeGuard?: UnattendedChildModeGuardResult;
      readonly rawError?: unknown;
    };

export class RoutingExecutionKernel {
  constructor(deps: RoutingExecutionKernelDeps);

  executeRoutedCreate<THandle extends { id: string }>(
    input: ExecuteRoutedCreateInput<THandle>,
  ): Promise<ExecuteRoutedCreateResult<THandle>>;

  rolloverManagedThread(input: RolloverManagedThreadInput): Promise<RolloverManagedThreadResult>;

  relayDispatchedChild(input: RelayDispatchedChildInput): Promise<RelayDispatchedChildResult>;

  switchAgentModelTier(input: SwitchAgentModelTierInput): Promise<SwitchAgentModelTierResult>;

  armManagedThreadFirstByteWatch(input: ArmManagedThreadWatchInput): void;
}
```

关键约束：

- `executeRoutedCreate` 在 `try/finally` 中强制配对 `acquireConcurrencySlot` / `transferConcurrencySlot` / `releaseConcurrencySlot` 以及 `beginPluginDispatchCreate` / `endPluginDispatchCreate`，杜绝槽位或 create 标记泄漏。
- 仅在 `classifyFailoverError` 判定 `retryable` 时写入 `circuitBreaker.recordFailure`；`agent-turn-after.ts` 的硬熔断路径（`hardBreakerAbortReason`）继续在调用内核前短路，保持与熔断器/接力完全解耦。
- `relayDispatchedChild` 统一透传 `readonly` 到 `appendToolCallBudgetSystemPrompt`，修复当前 `server/bot-runtime.ts:8265` 的遗漏。

### 2.2 C6 派发执行深模块：`server/dispatch-executor.ts`

对标 `server/handoff-executor.ts`，将 `bot_dispatch_agent` 的 `send`、`create` 与首字节超时续跑收拢为单实例深模块：

```ts
export interface DispatchExecutorDeps {
  readonly hostId: string;
  readonly botStore: BotStore;
  readonly memoryStore?: BotMemoryStore;
  readonly usageLedger?: UsageLedger;
  readonly botTaskService?: BotTaskService;
  readonly modelRouter?: ModelRouter;
  readonly routingFailover?: RoutingFailoverManager;
  readonly routingKernel?: RoutingExecutionKernel;
  readonly getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
}

/** 结构化会话上下文：替代原 39 字段平铺对象中的请求参数组 */
export interface DispatchSessionRequest {
  readonly botId: string;
  readonly sourceThreadId: string | null;
  readonly parentAgentId: string | null;
  readonly workspaceId: string;
  readonly cwd: string | null;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly title?: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly notifyOnComplete: boolean;
  readonly taskId: string | null;
  readonly taskTitle?: string | null;
  readonly routing: {
    readonly explicitProvider?: string;
    readonly modeId?: string;
    readonly thinkingOptionId?: string;
    readonly allowInteractiveMode: boolean;
    readonly profile?: string;
    readonly risk?: RoutingRiskLevel;
    readonly targetPaths?: readonly string[];
    readonly producerProvider?: string;
    readonly producerFamily?: string;
    readonly readonly?: boolean;
    readonly leaf?: boolean;
    readonly lazyToolConfig?: string;
    readonly requiredCaps?: readonly RoutingCapabilityRequirement[];
    readonly reviewMode?: ReviewMode;
    readonly fallbackBotProvider?: string;
  };
}

/** 仅随 hop 递增演进的最小尝试态（7 字段，零依赖透传） */
export interface DispatchWatchAttemptState {
  readonly watchedAgentId: string;
  readonly currentProvider: string;
  readonly plannedProvider: string;
  readonly triedProviders: readonly string[];
  readonly hop: number;
  readonly timeoutSec: number;
  readonly dispatchId: string | null;
}

export class DispatchExecutor {
  constructor(deps: DispatchExecutorDeps);

  executeSend(input: ExecuteDispatchSendInput): Promise<DispatchToolOutcome>;
  executeCreate(input: ExecuteDispatchCreateInput): Promise<DispatchToolOutcome>;
  private armFirstByteWatch(
    session: DispatchSessionRequest,
    attempt: DispatchWatchAttemptState,
    paseo: PaseoApi,
  ): void;
}
```

- `server/bot-tools.ts` 中 `bot_dispatch_agent` 仅保留：Zod schema 定义、leaf 拦截（`isCallerMarkedDispatchLeaf`）、确认门禁（`getConfirmGateError`）、`assertBotCanBindTask` 与调用 `dispatchExecutor.executeSend / executeCreate`。
- `DispatchFirstByteWatchParams`（39 字段）与顶层 `armDispatchFirstByteWatch` 彻底删除；`armFirstByteWatch` 直接访问实例 `this.deps` 并仅传递 `(session, attempt, paseo)`，且通过 `this.deps.routingKernel.executeRoutedCreate(...)` 执行超时继任，消除与 `bot_dispatch_agent(action="create")` 和 `relayDispatchedChild` 的三份重复逻辑。

### 2.3 热重载 `Transport closed` 回调恢复状态机

1. **统一 `OneShotDeliveryGate`（`server/delivery-gate.ts`）**：
   为 `bot_dispatches` 补齐与 `bot_delegations` 完全对称的 3 个原子 SQLite 转换：
   - `claimBotDispatchDelivery(dispatchId, nowIso)`：`UPDATE bot_dispatches SET callback_delivered = 1, callback_delivered_at = ?, updated_at = ? WHERE dispatch_id = ? AND callback_delivered = 0`
   - `releaseBotDispatchDeliveryForRetry(dispatchId, { attempts, lastError, retryability, nextRetryAt, updatedAt })`：`UPDATE bot_dispatches SET callback_delivered = 0, callback_delivered_at = NULL, callback_attempts = ?, callback_last_error = ?, callback_retryability = ?, callback_next_retry_at = ?, updated_at = ? WHERE dispatch_id = ? AND callback_delivered = 1`
   - `recordBotDispatchDeliverySuccess(dispatchId, { attempts, deliveredAt, updatedAt })`：清零错误/重试列并固化 `callback_delivered = 1`。

2. **统一重试通道与 `Transport closed` 短路识别（`server/callback-delivery-channel.ts`）**：
   - 新增 `isTransientTransportError(err)`：显式匹配 `Transport closed`、`ECONNRESET`、`EPIPE`、`ERR_IPC_CHANNEL_CLOSED`、`channel closed`、`socket hang up` 及 `Paseo agents API unavailable`；命中后直接返回 `{ ok: false, retryability: "retryable" }`，跳过 2s `ref.refresh()` 探针空等。
   - 新增 `DispatchCallbackDeliveryChannel`（复用同一退避序列 `CALLBACK_RETRY_BACKOFF_MS = [30_000, 60_000, 180_000, 600_000]`、热重载首轮快速重试退避 `5_000ms`、最大 5 次尝试、`24h` 回调 TTL 过期收口 `callback_retryability = "permanent"` / `callback_last_error = "callback_expired_ttl"`）。
   - **区分终态失败与瞬态失败**：`bot_dispatches` 回调遇 `retryable`（含 `Transport closed`、host 暂不可用、插件正在 `dispose`）时释放认领并排入重试定时器，**严禁**触发 `dispatchWakeupHooks.onUnavailable` 误杀父委派；仅当命中 `permanent`（源线程已归档/删除、Bot 不存在、策略永久拦截、超过 24h TTL）或耗尽 `maxAttempts` 后，才回调 `onUnavailable`。
   - **优雅卸载（`dispose()`）护栏**：通道进入 `disposing = true` 后，拒绝新建同步发送，直接落盘 `callback_delivered = 0, callback_retryability = 'retryable', callback_next_retry_at = nowIso` 让新实例启动 0ms 立即接手；对已在途的 `send` 若返回 `Transport closed`，在 SQLite 未关闭前立即执行 `release*ForRetry` 落盘。

3. **`sync` waiter 卸载降级与幂等防双唤醒**：
   - `BotDelegationCoordinator.dispose()` 遍历 `syncWaiters`：先对未终态委派调用 `memoryStore.markDelegationSyncFallback(delegationId)` 持久化 `sync_fallback = 1`，再清理定时器。
   - `handleBotTurnAfter` 与 `cancelDelegationRecord` 命中 `syncWaiters` 时增加守卫：`if (waiter && !this.disposed && !waiter.aborted && claimDelegationDelivery(...))`；若已进入 `disposed` 或 `context.signal.aborted`，跳过 `syncWaiter` 直接走持久化 `CallbackDeliveryChannel`，防止把结果塞进断开的 `sync` 工具通道后丢唤醒。
   - 重启对账：在 `index.server.ts` 首次获得可用 `servicePaseo` 时，顺序触发 `botDelegation.startCallbackRetry(paseo)` + `botRuntime.startDispatchCallbackRetry(paseo)` + `botDelegation.sweepActiveDelegations(paseo)`。所有重投均受 `OneShotDeliveryGate` 原子 `WHERE callback_delivered = 0` 门禁保护，确保并发触发与多轮对账**零双唤醒**。

```mermaid
stateDiagram-v2
  [*] --> Running: create/send 写入 bot_dispatches
  Running --> TerminalUndelivered: turn.after / confirmed archive<br/>callback_delivered = 0
  TerminalUndelivered --> Claimed: claimBotDispatchDelivery<br/>(CAS callback_delivered 0 -> 1)
  Claimed --> Delivered: sendAutomatedMessage 成功<br/>recordSuccess
  Claimed --> RetryScheduled: Transport closed / 瞬态失败<br/>releaseForRetry (0), backoff
  RetryScheduled --> Claimed: 独立定时器 / 热重载启动对账
  Claimed --> PermanentFailed: 源线程归档 / 耗尽 5 次 / 超 24h TTL<br/>release(permanent) -> onUnavailable
  Delivered --> [*]
  PermanentFailed --> [*]
```

### 2.4 关闭/归档事件与终态结算互斥判定：`server/dispatch-settlement-guard.ts`

```ts
export type DispatchCloseReason =
  | "close" // index.server.ts agent.close.after
  | "archive" // index.server.ts agent.archive.after
  | "sweep_missing" // sweep 确认目标不存在或已 archivedAt
  | "sweep_closed"; // sweep 观察到 !archivedAt && status === "closed"

export interface DispatchSettlementGuard {
  /** 同一 agentId 下串行执行 turn.after 结算与 close/archive 结算，消除 TOCTOU 竞态 */
  withAgentLock<T>(agentId: string, fn: () => Promise<T>): Promise<T>;
  /** 在 agent.turn.after 入口登记/注销在途结算 Promise */
  trackTurnAfter<T>(agentId: string, fn: () => Promise<T>): Promise<T>;
  /** close/archive 先等待在途 turn.after（有界 3_000ms）再进入锁内重查 */
  waitForInFlightTurnAfter(agentId: string, timeoutMs?: number): Promise<void>;
  /** 标记/清除处于 asks_user 暂停等待态的 dispatchId */
  markDispatchPaused(dispatchId: string): void;
  clearDispatchPaused(dispatchId: string): void;
  isDispatchPaused(dispatchId: string): boolean;
}
```

`handleDispatchedAgentClosedOrArchived(agentId, paseo, nowMs, { dispatchId, reason })` 互斥判定规则：

1. **接力豁免**：若 `routingFailover.isRelayInFlight(buildChildRelayKey(agentId))` 为真，立即返回（由接力内核统一替换旧记录）。
2. **等待在途 `turn.after`**：调用 `await settlementGuard.waitForInFlightTurnAfter(agentId, 3_000)`，随后进入 `settlementGuard.withAgentLock(agentId, ...)` 重查 `listActiveDispatchesByTargetAgentId(agentId)`；若已被 `turn.after` 正常结算（列表为空），直接返回。
3. **过滤暂停态与非归档休眠关闭**：
   - `reason === "close"` 或 `reason === "sweep_closed"` 时：
     - 跳过 `settlementGuard.isDispatchPaused(dispatch.dispatchId)`（处于 `asks_user` 等待态）。
     - 若探测 `ref.refresh()`（有界 `2_000ms`）确认 `!snap?.archivedAt`：
       - 若 timeline 已有匹配该 dispatch 的已完成回合产物 → 改走 `handleDispatchedAgentTurnAfter` 正常补结算（防止 `close` 早于 `turn.after` 到达导致假中断）；
       - 否则，对 `reason === "close"` 直接忽略（idle runtime close 不终结派发），对 `reason === "sweep_closed"` 仅当超过宽限期（默认 `15_000ms` 且无 `asks_user` 证据）才按 `closed` 收口。
   - `reason === "archive"` 或 `reason === "sweep_missing"` 时：
     - 若目标仍可拉取 timeline（有界 `2_000ms`）且存在匹配该 dispatch 的已完成回合产物（`turnMatched` 或末回合完成时间 `>= dispatch.createdAt` 且无报错）→ 优先补走 `handleDispatchedAgentTurnAfter` 正常结算；
     - 仅当确无完成证据时，将 `status` 更新为 `closed` 并通过 `DispatchCallbackDeliveryChannel` 投递 `[Dispatched Agent Closed]`。

---

## 3. `bots.sqlite` Schema 变更评估与最终拍板

| 维度                  | 方案 A：零 Schema 变更（停留在 `user_version = 16`）               | 方案 B（**拍板采用**）：仅可空/带默认值增量列（`user_version` 16 -> 17）                                                                                                                                                          |
| :-------------------- | :----------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`bot_delegations`** | 复用现有 v16 7 列，零变更                                          | 复用现有 v16 7 列，零变更                                                                                                                                                                                                         |
| **`bot_dispatches`**  | 无重试列；需反查 `bot_trigger_runs` 推算重试次数，或把退避态放内存 | 用 `ALTER TABLE ADD COLUMN` 追加 5 个对称列：`callback_attempts INTEGER NOT NULL DEFAULT 0`、`callback_last_error TEXT`、`callback_retryability TEXT`、`callback_next_retry_at TEXT`、`callback_delivered_at TEXT` + 1 个部分索引 |
| **原子性与幂等**      | 跨表状态易漂移，与 `OneShotDeliveryGate` 单表 CAS 契约不一致       | 与 `bot_delegations` 完全一致的单表原子 CAS，零双唤醒                                                                                                                                                                             |
| **热重载恢复**        | 内存退避态重载丢失，可能对永久失败目标反复空转                     | 持久化退避时间与错误分类，重启即按到期时间精确恢复                                                                                                                                                                                |
| **旧版回滚兼容**      | 完全兼容                                                           | **完全前向/回滚兼容**：旧版 v16 代码按旧列名 `INSERT`（新列自动取 `DEFAULT 0`/`NULL`），读取映射忽略未知列，且 `BotMemoryStore` 仅在 `currentUserVersion < BOT_MEMORY_SCHEMA_VERSION` 时迁移，不拒绝更高版本号                    |

**拍板结论**：采用 **方案 B（`user_version: 16 -> 17`）**。增量 SQL 仅包含幂等的 `PRAGMA table_info(bot_dispatches)` 列探测 + 5 条 `ALTER TABLE bot_dispatches ADD COLUMN` + 部分索引 `idx_bot_dispatches_pending_callback`，迁移耗时 `< 5ms`、零全表重写，且 `shared/settings.ts` 保持 `version: 1` 不变。

---

## 4. PR 拆分粒度与严格串行合入顺序

硬约束：所有触碰 `server/bot-runtime.ts`、`server/bot-tools.ts`、`server/bot-memory.ts`、`index.server.ts` 的 PR，彼此之间以及与 Wave 1 Group 1 / Group 2 均**严格串行合入**，每个 PR 独立通过 `npm run check:agent` 并可独立回滚。

| 顺序     | PR 标题建议（Conventional Commits）                                           | 核心改动面                                                                                                                                                                              | 独立价值与风险边界                                                                    |
| :------- | :---------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------ |
| **PR-1** | `feat(bots): persist dispatch callback retry across hot reloads`              | `bot-memory.ts`（v17 迁移）、`delivery-gate.ts`、`callback-delivery-channel.ts`、`bot-delegation.ts`（`syncWaiters` 降级）、`bot-runtime.ts`（接入通道）、`index.server.ts`（启动恢复） | 优先止血线上热重载 `Transport closed` 丢唤醒；不改路由与派发主逻辑                    |
| **PR-2** | `fix(bots): guard dispatched agent close and archive settlement races`        | 新建 `server/dispatch-settlement-guard.ts`、`bot-runtime.ts`、`bot-delegation.ts`、`index.server.ts`                                                                                    | 根治 `handleDispatchedAgentClosedOrArchived` 提前归档假中断，先锁死状态机单测再动重构 |
| **PR-3** | `refactor(bots): extract routing execution kernel from bot runtime`           | 新建 `server/routing-execution-kernel.ts`、`bot-runtime.ts`（瘦身薄委托）、`tests/`                                                                                                     | 落实 C5，`bot-runtime.ts` 净减 `>= 900` 行，零回退 Wave 0 `#138` 护栏                 |
| **PR-4** | `refactor(bots): extract dispatch executor and remove watch param forwarding` | 新建 `server/dispatch-executor.ts`、`bot-tools.ts`（薄 adapter）、`tests/`                                                                                                              | 落实 C6，清零 39 参数透传，`bot-tools.ts` 净减 `>= 1,100` 行                          |

---

## 5. 回滚方式

- **代码级按 PR 逆序回滚**：`PR-4 -> PR-3 -> PR-2 -> PR-1` 均可单独 `git revert`，无跨 PR 耦合断裂。
- **数据库兼容保障**：回滚 PR-1 后，宿主机 `bots.sqlite` 即使已升级到 `user_version = 17`，旧版 v16 插件直接启动读写无报错（新增 5 列带默认值/可空，旧代码忽略即可，无需执行向下 DDL）。
- **重载窗口约束与降级止血**：
  - 每次 `paseo plugin reload team-collab` 后，新实例首次获取 `servicePaseo` 即自动扫描未投递 `bot_delegations` 与 `bot_dispatches` 并在 `<= 5s` 内补投。
  - 若线上突发回调风暴，可通过宿主机已有 Bot guardrail 暂停或环境变量/内部配置开关（`TEAM_COLLAB_DISABLE_DISPATCH_CALLBACK_RETRY=1`，仅在 PR-1 中作为应急只读逃生开关）立即降级为仅记录日志、不自动重投，保留全部数据待排查。

---

## 6. 量化验收指标

| 指标项                                         | 基线现状                                                            | 目标值                                                                                                                              | 验证方式                                                       |
| :--------------------------------------------- | :------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------- |
| `armDispatchFirstByteWatch` 平铺参数数         | 39 字段（`DispatchFirstByteWatchParams`）                           | **0**（删除该接口，看门狗仅接 `(session, attempt, paseo)` 且无依赖透传）                                                            | 代码审查 + TypeScript 编译 + `tests/dispatch-executor.test.ts` |
| `server/bot-runtime.ts` 行数瘦身               | 12,060 行                                                           | 净减少 **`>= 900` 行**（路由/槽位/接力下沉至 `routing-execution-kernel.ts`）                                                        | `wc -l server/bot-runtime.ts`                                  |
| `server/bot-tools.ts` 行数瘦身                 | 5,551 行                                                            | 净减少 **`>= 1,100` 行**（`bot_dispatch_agent` 与看门狗下沉至 `dispatch-executor.ts`）                                              | `wc -l server/bot-tools.ts`                                    |
| 热重载 `Transport closed` 压测丢唤醒率         | 100% 丢失（`bot_dispatches` claim 后不释放）                        | 连续 20 次模拟 `Transport closed` + 实例重建后 **丢唤醒 = `0` 且双唤醒 = `0`**                                                      | `tests/callback-reload-recovery.test.ts`                       |
| `handleDispatchedAgentClosedOrArchived` 假中断 | `close`/`archive` 并发竞态、idle close、`asks_user`、接力在途均误报 | 上述 4 类场景回归测试 **假中断 = `0`**，且真实未完成归档仍 100% 正常通知                                                            | `tests/dispatch-settlement-guard.test.ts`                      |
| Wave 0 `#138` 护栏零回退                       | `#138` 现有 6 个测试文件全绿                                        | 硬熔断解耦、`loop:pingpong`、`same_model_noop`、`review` 重锚、默认 `modeId`、`asks_user` 全绿 + 新增内核与 `readonly` 接力回归测试 | `npm run check:agent`                                          |
| 旧版回滚 SQLite 兼容性                         | `user_version = 16`                                                 | v17 库可被模拟 v16 旧查询/写入零报错读写                                                                                            | `tests/callback-reload-recovery.test.ts`                       |
