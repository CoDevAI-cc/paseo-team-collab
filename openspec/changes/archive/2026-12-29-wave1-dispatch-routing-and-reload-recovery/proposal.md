# 提案：Wave 1 Group 3 — 路由/派发执行内核下沉、热重载回调恢复与提前归档假中断修复

> **归档状态（2026-12-29）**：4 个编码 PR 已全部随 `#149`、`#152`、`#154`、`#157` 合入 `main` 并包含于 `v0.8.0`（`#160`）；线上日志复核待补记，详见 [tasks.md](./tasks.md)。

## 1. 背景与目标

`server/bot-runtime.ts`（12,060 行）与 `server/bot-tools.ts`（5,551 行）当前同时承载了三套几乎重复的“模型路由 → 并发槽位预占 → `modeCandidates` 建 Agent → 槽位转移/释放 → 接力续跑”编排，叠加首字节超时看门狗 `armDispatchFirstByteWatch` 的 39 字段平铺透传，维护和加护栏的成本越来越高。同时，Wave 0 上线观测到两类高影响运行态缺陷：

1. **热重载 `Transport closed` 丢唤醒**：`bot_dispatches` 回调在发送前即置 `callback_delivered = 1`，发送遇 `Transport closed` 后既不释放认领也不重试，直接丢唤醒甚至误把父委派判 `failed`；`bot_delegations` 的内存 `syncWaiters` 在热重载 `dispose()` 时未先标记 `sync_fallback = 1`，存在窄窗口丢回调风险。
2. **`handleDispatchedAgentClosedOrArchived` 提前归档假中断**：`agent.close.after`（idle runtime close）与 `agent.archive.after` 并发触发时，既不等待在途 `agent.turn.after` 结算，也不区分 `asks_user` 暂停态、跨 Provider 接力在途态与普通休眠关闭，导致已正常完成或等待回复的派发被错判为 `[Dispatched Agent Closed]` 并丢弃真实结果。

本变更以 4 个严格串行、可独立回滚的 PR 收口 4 件事：

- **回调恢复与 `bots.sqlite` v17 增量迁移**：给 `bot_dispatches` 补齐与 `bot_delegations` 对称的持久化重试通道，显式处理 `Transport closed` 瞬态重连、启动对账、幂等防双唤醒与 `sync` waiter 降级。
- **提前归档假中断护栏**：建立按 `agentId` 串行化的终态结算互斥锁，分离 `close` / `archive` / `sweep` 事件语义，在判 `closed` 前核验在途 `turn.after` 与末回合产物。
- **C5 路由/并发槽位/接力执行内核**：抽取 `server/routing-execution-kernel.ts`，统一托管线程与派发子 Agent 的 9 步路由/槽位/接力时序，保留 Wave 0 `#138` 全部护栏零回退。
- **C6 `bot_dispatch_agent` 下沉**：对标 `server/handoff-executor.ts` 先例抽取 `server/dispatch-executor.ts`，消除 `DispatchFirstByteWatchParams` 的 39 字段透传，把 `server/bot-tools.ts` 的 `bot_dispatch_agent` 瘦身为薄 adapter。

## 2. 覆盖范围

| 模块                | 覆盖内容                                                                                                                                | 目标产出                                                                                                                                                                       |
| :------------------ | :-------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **热重载回调恢复**  | `bot_dispatches` 持久化回调通道、`Transport closed` 瞬态分类、启动对账、`syncWaiters` 卸载降级、`24h` TTL 过期收敛                      | `server/bot-memory.ts`（v16 -> v17）、`server/delivery-gate.ts`、`server/callback-delivery-channel.ts`、`server/bot-delegation.ts`、`server/bot-runtime.ts`、`index.server.ts` |
| **假中断护栏**      | Per-Agent 结算锁、`inFlightTurnAfter` 追踪、`close`/`archive`/`sweep` 语义分离、`asks_user` 与 `isRelayInFlight` 豁免、末回合产物补结算 | `server/dispatch-settlement-guard.ts`、`server/bot-runtime.ts`、`server/bot-delegation.ts`、`index.server.ts`                                                                  |
| **C5 路由执行内核** | 统一 9 步路由解析、并发槽位占/转/释、`modeCandidates` 降级、失败熔断、跨 Provider 线程滚动与子 Agent 接力、首字节看门狗续挂             | `server/routing-execution-kernel.ts`、`server/bot-runtime.ts`（薄委托）                                                                                                        |
| **C6 派发下沉**     | `bot_dispatch_agent` 的 `send`/`create`/首字节超时续跑下沉至独立执行器，清零 39 参数透传                                                | `server/dispatch-executor.ts`、`server/bot-tools.ts`（薄 adapter）                                                                                                             |

## 3. 依赖关系与合入约束

- **基线依赖**：建立在 `main @ edde358` 之上，直接承接 Wave 0 `#138`（硬熔断解耦、`loop:pingpong`、`same_model_noop`、`review` Stage 2 重锚、`asks_user` 暂停传导、`send` 存在性校验、默认 `modeId` 护栏）、`#140`（活跃运行守卫、链接去重、关闭缓存刷新）与 `#141`。
- **与 Wave 1 Group 1 / Group 2 的串行约束**：`server/bot-runtime.ts`、`server/bot-tools.ts`、`server/bot-memory.ts`、`index.server.ts` 为高冲突热点文件，本变更的 4 个 PR 必须与 Group 1 / Group 2 在上述文件上**严格串行合入**（每次仅一个 PR 触碰热点文件，合入 `main` 后下一个 PR rebase 再推进）。
- **配置与 Schema 兼容**：`shared/settings.ts` 保持 `version: 1` 不变；`bots.sqlite` 从 `user_version = 16` 升至 `17`，仅对 `bot_dispatches` 执行 `ALTER TABLE ADD COLUMN` 追加 5 个可空/带默认值增量列，旧版本回滚可直接忽略新列正常运行。

## 4. 不做清单

- **不触碰 C7 线程清扫**：不改 `sweepStaleDelegationThreads`、`sweepStaleScheduleThreads`、`sweepTaskCompletedHumanThreads` 与线程归档策略。
- **不触碰 C10 租约内核**：不改 Gitea/Workspace 临时租约、元数据脱敏与刷新逻辑。
- **不改前端 UI 与 RPC 契约**：不修改 `client/`、`index.client.tsx`、`shared/contracts.ts` 或新增外部 RPC。
- **不改 `ModelRouter.resolve()` 四阶段路由算法语义**：保留 `openspec/specs/model-routing/spec.md` 与 `openspec/specs/result-settlement/spec.md` 既有契约不变，也不持久化 `routingFailover` 的内存首字节计时器表（热重载后由启动扫描与 60s sweep 兜底）。
- **不改动包版本号与发布配置**：`package.json` 版本号与 README 徽章保持不变。
