# 任务清单：消息与结算链路架构收拢

## Wave 0 — OpenSpec 规格与脱敏基线留档

- [x] 新建 `openspec/changes/messaging-architecture-deepening/proposal.md`
- [x] 新建 `openspec/changes/messaging-architecture-deepening/design.md`
- [x] 新建 `openspec/changes/messaging-architecture-deepening/specs/result-settlement/spec.md`
- [x] 新建 `openspec/changes/messaging-architecture-deepening/tasks.md`
- [x] 只读查询实库生成脱敏基线 `openspec/changes/messaging-architecture-deepening/baseline.md`
- [x] 通过 `openspec validate messaging-architecture-deepening --strict --no-interactive`

## Wave 1 PR-A — `#1` Result-settlement pipeline 收拢（零 schema 改动）

- [x] 新增 `shared/result-settlement.ts`（唯一优先级、命名上限常量、脱敏前置格式化、溢出指针编解码，纯函数、Hermes 安全）
- [x] 新增 `server/result-overflow-store.ts`（`0o700`/`0o600` 原子落盘、防穿越回读、失败优雅降级）
- [x] 收拢 5 处调用点：`shared/turn-classifier.ts`、`index.server.ts`、`server/bot-runtime.ts`、`server/bot-delegation.ts`、`server/bot-memory.ts`
- [x] 委派终态在截断前从完整脱敏文本解析 `VERDICT:` 行
- [x] 核查 `docs/`、`README.md`、`OVERVIEW.md` 是否引用过期截断上限
- [x] 新增定向单测覆盖优先级、Markdown 保留、全量脱敏、溢出往返、路径穿越、降级与 `v15` 零变更断言
- [x] 通过完整验证门禁（`typecheck`、`lint`、`format:check`、`test:agent`、`vite build`、`pack:check`）

> 范围外后续跟进项（Wave 2）：`server/bot-scheduler.ts:982,1136,1170` 与 `server/bot-notifier.ts:381` 存在未脱敏 `.slice(0, 240|400)`，留待 Wave 2 一并收拢（PR-A 不改动这两个文件）。

## Wave 2 PR-B — `#2` Callback delivery outbox（v15 -> v16 高危迁移）

- [ ] 设计并评审 `v15 -> v16` 迁移方案与回滚脚本（**合入前停下请示人工确认并备份实库**）
- [ ] 持久化投递队列、退避状态与幂等键
- [ ] 隔离库升级演练与回归测试

## Wave 3+ PR-C ~ PR-G

- [ ] PR-C：`#3` Turn ownership 与并发归属收拢
- [ ] PR-D：`#4` Dispatch wake-up 与重试退避统一
- [ ] PR-E：`#5` Delegation / task 终态联动去重
- [ ] PR-F：`#6` Thread / caller 上下文与溢出正文回读工具
- [ ] PR-G：`#7` 指标复测（对照 `baseline.md`）、回归护栏与 OpenSpec 归档
