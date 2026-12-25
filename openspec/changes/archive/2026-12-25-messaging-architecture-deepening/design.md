# 技术设计：消息与结算链路架构收拢

## 1. 统一术语表（Glossary）

| 术语              | 定义                                                                                   |
| :---------------- | :------------------------------------------------------------------------------------- |
| Surface Limit     | 某类输出载体允许的最大字符数（如 `turnPreview: 240`、`delegationSummary: 6000`）。     |
| Full Result Text  | 保留 Markdown 的完整最终助手回复正文（来自 `assistantText`）。                         |
| Turn Preview      | 专供 `usage.sqlite` `turn_events.result_summary` 的 240 字符单行纯文本摘要。           |
| Result Settlement | 将候选正文按唯一优先级取值、执行全量脱敏、按载体上限截断并在必要时溢出落盘的过程。     |
| Overflow File     | 脱敏后正文超过 `delegationSummary`（6000）时落盘到 `bots/result-overflow/` 的文件。    |
| Overflow Pointer  | 追加在截断后 `result_summary` 尾部的可解析引用标记，指向对应 Overflow File。           |
| Overflow Degraded | 溢出落盘失败或未提供落盘目录时，退回安全截断提示而不抛异常阻塞结算的降级状态。         |
| Hermes Safe       | 客户端/共享包内不在 `for`/`for...of`/`for...in` 循环体创建延迟闭包，无 `node:*` 依赖。 |

## 2. 总体架构与 PR-A ~ PR-G 依赖关系

```mermaid
flowchart LR
  A["PR-A: #1 Result-settlement pipeline (v15)"] --> B["PR-B: #5 Discrete delegation state + obs cols (v15 -> v16)"]
  B --> C["PR-C: #2 OneShotDeliveryGate"]
  C --> D["PR-D: #3 CallbackDeliveryChannel & backoff timers"]
  D --> E["PR-E: #4 Shrink agent.turn.after & legacy slices"]
  E --> F["PR-F: #6 Unify turn-routing identity & stale-turn guards"]
  F --> G["PR-G: #7 Narrow ensureTaskFor* & docs align (archive pending)"]
```

- **#1 Result-settlement（PR-A，Wave 1 已合入）**：零 schema 变更，先收敛正文优先级、脱敏顺序、长度上限与溢出指针。注：`readResultOverflow`（`server/result-overflow-store.ts:111`）当前零生产调用（仅单测覆盖），留二期按需接入 UI/RPC。
- **#5 Discrete delegation state + 观测列一次性升 v16（PR-B，Wave 2 已合入）**：高危实库迁移节点。一次性在 `bot_delegations` 增补 `outcome_kind`、`callback_retryability`、`callback_delivered_at`、`callback_next_retry_at`、`sync_fallback` 5 列，将 `TIMEOUT:` 与 `[permanent]` 字符串前缀协议切换为离散列（保留发版 1 周后删除的只读兜底），并同步落盘 `callback_delivered_at`、`callback_next_retry_at`、`sync_fallback`。
- **PR-C ~ PR-G（Wave 2–3）**：PR-C（`#2` `OneShotDeliveryGate`）、PR-D（`#3` `CallbackDeliveryChannel` + 独立指数退避定时器）、PR-E（`#4` `agent.turn.after` 瘦身 + 遗留 `.slice` 收拢）、PR-F（`#6` 收窄版：统一 `turn-routing` 身份解析与 stale-turn 守卫，零 schema 变更；`readResultOverflow` 留二期）、PR-G（`#7` `ensureTaskFor*` 接口收窄 + LOW-4 收口 + 文档对齐；暂不执行 `openspec archive`，留待 PR-G 合入后统一归档）。

## 3. PR-A 深模块设计：`result-settlement`

### 3.1 模块边界

1. `shared/result-settlement.ts`（纯逻辑、零 `node:*`、Hermes 安全）
   - 导出命名上限常量 `RESULT_SURFACE_LIMITS`：

| Surface Key               | 上限 | 格式策略                | 对应载体                                                             |
| :------------------------ | :--- | :---------------------- | :------------------------------------------------------------------- |
| `turnPreview`             | 240  | 脱敏 + 去 Markdown 单行 | `shared/turn-classifier.ts` -> `usage.sqlite` `turn_events`          |
| `delegationSummary`       | 6000 | 脱敏 + 保留 Markdown    | `server/bot-delegation.ts` -> `bot_delegations` 与委派回调正文       |
| `dispatchRecordSummary`   | 2000 | 脱敏 + 保留 Markdown    | `server/bot-memory.ts` `updateBotDispatchStatus` -> `bot_dispatches` |
| `dispatchCallbackSummary` | 1200 | 脱敏 + 保留 Markdown    | `server/bot-runtime.ts` 派发唤醒消息 & Plan Gate REVISE 反馈         |
| `triggerRunSummary`       | 400  | 脱敏 + 单行             | `server/bot-runtime.ts` `formatSettledTriggerRunSummary`             |
| `triggerEventSummary`     | 240  | 脱敏 + 单行             | `server/bot-runtime.ts` 派发回调触发事件摘要                         |
| `delegationListSnippet`   | 140  | 脱敏 + 单行             | `server/bot-delegation.ts` `bot_delegation_status` 列表模式          |

- 导出唯一字段优先级解析 `resolveResultText(candidates, options?)`：
  - 默认优先级：`assistantText` > `resultText` > `resultSummary` > `errorMessage`。
  - `preferError: true`（仅用于失败态定时运行）：`errorMessage` > `assistantText` > `resultText` > `resultSummary`。
  - 跳过空白字符串，返回首个非空原样文本（不做截断与去 Markdown）。
- 导出统一格式化入口 `settleResultText(raw, options)`：
  - **先调用 `redactSecrets`（复用 `shared/turn-classifier.ts`）处理完整正文**，再按 surface 决定去 Markdown、单行折叠和截断。
  - 当传入 `overflowPointer` 且超出 `maxChars` 时，预留指针空间截断前缀并把指针拼到尾部，保证返回值 `length <= maxChars`。
  - 无指针截断时追加 `...[truncated]`（`overflowDegraded: true` 时为 `...[truncated; overflow unavailable]`），总长同样 `<= maxChars`。
- 导出溢出指针编解码：`formatOverflowPointer`、`parseOverflowPointer`、`OVERFLOW_DIR_NAME`（`"result-overflow"`）。
  - 指针格式：`\n\n...[truncated (${originalChars} chars) · full output: result-overflow/${fileName}]`
  - `parseOverflowPointer` 使用尾部锚定正则（`\]\s*$`），防止正文中的诱饵指针劫持解析；`fileName` 严格匹配 `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.md$/`，禁止 `..`、`/`、`\`、前导 `.` 与控制字符。
  - UTF-16 截断边界剔除孤立高代理（`0xD800..0xDBFF`），避免切碎 emoji。

2. `server/result-overflow-store.ts`（薄 server 存储适配层）
   - `resolveResultOverflowDir(botsRootDir)`：返回 `path.join(botsRootDir, "result-overflow")`，不硬编码 live HOME，测试环境通过临时 `dataDir` 天然隔离。
   - `buildSafeOverflowFileName(scopeKey, redactedContent)`：将 `scopeKey` 清洗为 `[a-zA-Z0-9_-]{1,64}`，拼接内容 SHA-256 前 8 位十六进制（`${safeKey}-${hash8}.md`），防穿越并避免重试互相覆盖。
   - `writeResultOverflow({ overflowDir, scopeKey, content })`：先创建目录（`mode: 0o700` 并 `chmodSync`），校验解析路径严格位于 `overflowDir` 内，经临时文件写盘（`mode: 0o600`）后原子 `renameSync`。任何错误返回 `{ ok: false, error }`，不抛异常。
   - `readResultOverflow(overflowDir, pointerOrFileName)`：接受完整截断文本或文件名，校验正则与目录边界后使用 `openSync(..., O_RDONLY | O_NOFOLLOW)` + `fstatSync(fd)`（验证普通文件）+ `readFileSync(fd, "utf8")` 读取，消除 `lstat -> read` TOCTOU；非法或缺失返回 `null`。
   - `settleDelegationResultWithOverflow({ raw, scopeKey, overflowDir, maxChars })`：统一入口。对完整文本仅执行一次 `redactSecrets`；未超限直接返回；超限时尝试落盘并附加指针；落盘失败返回降级截断文本与 `overflowDegraded: true`。返回同时包含 `fullRedacted` 供委派终态在截断前解析 `VERDICT:` 行。

### 3.2 五处调用点收拢映射

| 文件                        | 原问题                                                       | 改造后                                                                                                                                                                                                                                                                                         |
| :-------------------------- | :----------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared/turn-classifier.ts` | 裸数字 `240`，被上游误当完整正文                             | 导出 `TURN_PREVIEW_LIMIT = 240` 被 `RESULT_SURFACE_LIMITS.turnPreview` 再导出（避免 ESM 循环依赖 TDZ）；`extractTurnArtifacts` 保留等价的 `sanitizeTextPreview(finalAssistantText, TURN_PREVIEW_LIMIT, { stripMarkdown: true })`（行为同 `settleResultText(..., { surface: "turnPreview" })`） |
| `index.server.ts`           | `4711`/`4760` 反转写成 `resultSummary \|\| assistantText`    | 4 处全部改为 `resolveResultText(artifacts)`（`assistantText` 严格优先）                                                                                                                                                                                                                        |
| `server/bot-runtime.ts`     | 裸数字 `1200` / `240` / `400`                                | 统一调用 `settleResultText` 对应 surface（回调保留 Markdown、触发摘要单行）                                                                                                                                                                                                                    |
| `server/bot-delegation.ts`  | 裸数字 `6000` / `140` / `1200`、超长无落盘、截断后丢 Verdict | 终态/暂存/失败/sweep 走 `settleDelegationResultWithOverflow`；先从 `fullRedacted` 解析 `VERDICT:`；列表用 `delegationListSnippet`；Plan Gate 用 `dispatchCallbackSummary`                                                                                                                      |
| `server/bot-memory.ts`      | `updateBotDispatchStatus` 裸数字 `2000` 且未脱敏             | 使用 `settleResultText(patch.resultSummary, { surface: "dispatchRecordSummary" })`                                                                                                                                                                                                             |

### 3.3 边界与安全策略

- **全量脱敏前置**：`redactSecrets` 在截断、计算哈希和写入溢出文件之前对完整原文执行。即使秘密出现在第 6,001 字符之后，也不会写入 `result_summary` 或溢出文件。
- **权限最小化**：溢出目录 `0o700`，溢出文件 `0o600`。
- **路径穿越防御**：写与读均经过文件名白名单正则 + `path.resolve` 前缀核验 + 读取端 `openSync(O_NOFOLLOW)` + `fstatSync(fd).isFile()` 拒符号链接并消除 TOCTOU。
- **优雅降级**：目录缺失、只读磁盘或配额失败时，不抛异常阻塞委派结算，输出 `...[truncated; overflow unavailable]` 并保持长度 `<= 6000`。
- **Hermes 兼容**：`shared/result-settlement.ts` 无 `for`/`for...of`/`for...in` 延迟闭包，无 `node:*` 导入。

## 4. 向后兼容性与回滚方式

- **PR-A（Wave 1）零 schema 变更**：`bots.sqlite` `user_version` 维持 `15`；`usage.sqlite` 表结构与 `turn_events.result_summary`（240 纯文本预览）不变；既有 `bot_delegations` 末尾为 `...[truncated]` 的旧记录仍可正常读取。
- **PR-B（Wave 2）`v15 -> v16` 增量加列与过渡兜底**：`bot_delegations` 仅通过幂等 `ALTER TABLE ADD COLUMN` 增补 5 列并在事务内仅对目标列为 `NULL` 的历史前缀行回填，不破坏现有列与历史数据；读路径与 SQL 优先读离散列并保留发版 1 周后删除的只读兼容兜底。合入前需人工确认并备份 `bots/bots.sqlite*`；若需紧急回滚，直接用备份恢复实库并 `git revert` PR-B。
