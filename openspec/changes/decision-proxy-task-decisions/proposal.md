# 提案：代理决策层与任务自动决策关联

## 1. 背景与目标

Bot 委派或评审出现 `escalate_to_user` 及 `intent === "decision"` 升级时，目前全部直接打断真人处理，缺少风险分级、先例复用和与任务的关联记录。本变更新增代理决策层（Decision Proxy），在不污染执行链路和交付物表的前提下，把低中风险的常规判断沉淀为可审计、可追溯的任务决策记录。

## 2. 分期拆分

| 阶段               | 范围                                                                                                                                                                                                                  | 默认运行态                                     |
| :----------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------- |
| **PR-1（本阶段）** | OpenSpec 提案、`shared/decision-proxy.ts` Schema 与 Unicode 截断工具、`bots/bots.sqlite` 两表迁移、`usage.sqlite` `decision_proxy` 审计分类、硬判风险引擎、`bot-delegation.ts` Shadow Mode 主挂点、任务摘要与详情投影 | `shadow`（只评估记录，原样透传升级通知和回调） |
| **PR-2**           | 任务板/详情抽屉极简决策区 UI、Override / Confirm RPC、单日单 Bot 推翻 >= 2 次熔断降级回 `shadow`                                                                                                                      | `shadow`                                       |
| **PR-3**           | `auto_l1` 与 `auto_l2_delayed` 自动生效模式、Scheduler L2 延迟自动提交、Plan Gate L1 分流、Curator 先例提案演化                                                                                                       | 人工按策略切换                                 |

## 3. 已拍板默认取舍（@jerry）

1. **L2 冷静期与静默时段**：L2 延迟自动提交默认冷静期为 15 分钟；命中 `quietHours` 时暂停计时，并将生效时间顺延至非静默时段再自动生效。
2. **先例库共享范围**：先例库默认按 `owner_member_id` 成员共享，同一 Owner 名下的多个 Bot 复用同一组 `active` 先例，跨 Owner 严格隔离。

## 4. 不做清单（PR-1）

- 不修改 `client/`、`index.client.tsx`、`package.json`（版本号保持 `0.7.0`）及宿主机配置（如 `bots-registry.json`）。
- 不将决策记录写入 `bot_task_links` 或 `bot_task_deliverables`，不改变 `deriveBotTaskExecutorKind` 与 `driftState` 语义。
- 不拦截或改写 `verdict`、`sendInAppNotification`、`syncWaiters` 与终态回调。
- PR-1 不归档本 OpenSpec 变更（待 PR-3 完成后归档）。
