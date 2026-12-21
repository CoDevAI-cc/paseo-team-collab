# 技术设计：Hub H3a-detail 三方合并与 H3b 技能 PR 回流

## 1. 摘要分离与快照模型

- `hubBinding.lastSyncedDigest` 维持存储原始蓝图摘要 `detail.blueprint_content_sha256`，确保与 Phase 1 `baseline` 摘要比较 100% 对齐。
- `hubBinding.lastSyncedDetailDigest` 存储 H3a-detail 组合详情摘要 `detail.content_sha256`，专用于 `If-None-Match` ETag 协商与 `expectedDetailDigest` 乐观锁。
- `hubBinding.lastSyncedAt` 记录最近一次应用成功的 ISO 时间戳；`bot_hub_attach` 绑定或重绑时将二者置 `null`。
- `<botDir>/hub-baseline-snapshot.json` 由 `BotStore.readHubBaselineSnapshot` / `writeHubBaselineSnapshot` 管理：
  - 写入走 `HubBaselineSnapshotSchema.parse`（默认剥离未知字段，杜绝凭据落盘）与 `writeFileAtomicSecure(..., 0o600)`。
  - 读取检查 `BotIdSchema`、目录越界、`lstatSync` 非 symlink 且为普通文件，缺失或损坏返回 `null`。
  - 仅保存模板层非秘密字段（`version`、绑定坐标、三类摘要、`syncedAt`、`soul`、`agents`、`skills`、`knowledgeLoadout`）。

## 2. 纯函数三方合并器（`shared/hub-three-way-merge.ts`）

- 保持纯 JS/TS，零 Node API，不在循环体创建延迟闭包，兼容 Hermes 与前端 bundle。
- 统一 `\r\n` 为 `\n` 后按行执行 diff3：
  - `local === remote` 直接返回 `unchanged`。
  - `base === null` 时：本地仅空白则快进为远端；本地非空则返回显式冲突块（`<<<<<<< LOCAL` / `=======` / `>>>>>>> HUB`），绝不静默覆盖。
  - `base !== null` 时：仅远端改则快进，仅本地改则保持本地；双方均改则对裁剪公共前后缀后的窗口执行 LCS 对齐。
  - 裁剪窗口行对超过 `2_000_000` 时退化为整文件冲突块，避免 CPU 卡死。
  - 双方重叠且内容完全一致时收敛为无冲突；不同则生成带 `startLineInMerged` 的结构化 `conflicts[]`。
- `hasUnresolvedConflictMarkers` 检测行首 `<<<<<<<` 或 `>>>>>>>` 标记，避免把 Markdown Setext `=======` 误判为冲突。

## 3. H3a-detail 预览与受控应用

- `fetchTeamBotBlueprintDetail` 在发请求前拒绝空串、含 `/`、`\`、`..` 或 `\0` 的 `blueprintId`；在检查 `response.ok` 前优先处理 `304 Not Modified`。
- `previewBlueprintForBot` 严格只读，不写盘、不改 registry：
  - 仅当 `!forceRefresh` 且本地快照同时匹配当前 `(hubUrl, envId, envSlug, blueprintId)` 与 `binding.lastSyncedDetailDigest` 时，才发送 `If-None-Match`。
  - 收到 `304` 用匹配快照作远端计算本地差异，避免删快照后收到 `304` 无法预览。
  - 区分 `404 code=NOT_FOUND`（`blueprint_not_found`）与其他 `404`（`hub_not_deployed`），保留 `403` 子码（`ENV_OWNER_REQUIRED`、`MEMBER_ENV_MISMATCH`、`MEMBER_INACTIVE`）。
- `applyBlueprintForBot`：
  - 强制要求 `expectedDetailDigest`，远端摘要不一致时返回 `stale_preview` 且零写盘。
  - 支持 `merge` / `keep_local` / `use_remote` 与 `resolvedSoulMarkdown` / `resolvedAgentsMarkdown`；任何未解决冲突均拒写返回 `conflict`。
  - 落盘前二次校验 `hubBinding` 未被并发 detach/重绑；仅在内容变化时写 `SOUL.md` / `AGENTS.md`，随后原子写快照、更新 `hubBinding` 与 `bot.hub.blueprint_apply` 元数据审计。

## 4. H3b 本地脱敏预检与 PR-only 回流

- `shared/hub-skill-preflight.ts` 与 Hub `team-bots-skill-gate.ts` 对齐：
  - 使用 `TextEncoder`（零 `Buffer`/Node API），校验数量（1..50）、单文件（<=256 KB）、总量（<=1 MB）、请求体估算（<=1,572,864 bytes）、深度（<=5）、路径白名单（唯一根 `SKILL.md`、`references/*`、`scripts/*`）、隐藏/敏感文件名及禁止资产（`MEMORY.md`、`USER.md`、`memory/`、`profiles/`）。
  - 校验 NUL、孤立代理项、ELF/Mach-O/PE magic 与控制字节。
  - 对所有文件与元数据文本（`title`/`summary`/`pr_title`/`pr_body`）执行秘密、本机主目录路径、内网域名（排除 `codevai.local`）、私网 IPv4、非占位邮箱扫描。
  - 存在 `scripts/*` 时未传 `confirmScripts=true` 返回 `SCRIPTS_ACK_REQUIRED`；确认后拦截 6 类高危脚本模式。
  - 所有诊断消息为固定模板，绝不回显命中原文。
- `server/hub-skill-promoter.ts`：
  - 严格二选一来源：`proposalId`（必须属于当前 Bot、`status === "accepted"`、仅限 `private_skill` 或 `knowledge`）或 `skillId`；所有文件读取均校验 `lstatSync`/`realpathSync` 非 symlink 且不越界。
  - `knowledge` 提案打包为干净的 `SKILL.md` + `references/<safe-basename>.md`。
  - 先跑本地预检再读凭据与发 HTTP；失败返回 `blocked_local` 且零网络请求。
  - 请求体严格只含 Hub `.strict()` 声明字段，使用 `memberId`（不传 `member_id`），仅当传 `sourceId` 时带 `publish_mode: "pull_request"`，绝不发送 `direct_push`。
  - 返回 `422` 诊断与 `200/202` 提示文本均先过滤凭据与敏感信息；仅写元数据审计 `bot.hub.skill_promote`。

## 5. 权限与人工确认边界

- RPC：`hub_blueprint_preview` 走 `assertCanView`；`hub_blueprint_apply` 与 `hub_promote_skill` 在任何网络请求、读盘或写盘之前执行 `assertCanEdit`。
- Bot 工具：`bot_hub_diff_blueprint` 只读免确认；`bot_hub_apply_blueprint` 与 `bot_hub_promote_skill` 无论 `writePolicy` 为何值，均强制要求 `confirmed: true`。
- `memberId` 解析优先级：`input.memberId` → `triggeredByMemberId`（团队 Bot 来自触发线程 `createdByMemberId`）→ `bot.ownerMemberId`。
