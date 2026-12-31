export const TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_ID = "team-collab-memory-knowledge";
export const TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_VERSION = "1.0.0";

export const TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_MARKDOWN = `---
name: team-collab-memory-knowledge
description: 可写记忆、只读 4 层知识、规则进化提案与 Hub 同步安全边界
when_to_use: 当需要写入记忆、读取/维护知识文档、修改 SOUL.md/AGENTS.md 或执行 Hub blueprint/skill 同步时
---

# 记忆、知识与安全进化边界

## 触发场景
- 需要沉淀偏好、排障结论或每日过程记录
- 需要查阅团队/宿主规范、项目事实或 Bot 专属参考文档
- 发现 \`SOUL.md\`、\`AGENTS.md\`、\`USER.md\`、私有 skill 或知识文档需要改进
- 准备使用 Hub 的 \`apply_blueprint\` 或 \`promote_skill\`

## 层级与读写权限表

| 存储位置 | 读写属性 | 作用域与用途 | 写入方式 |
| :--- | :--- | :--- | :--- |
| \`MEMORY.md\` | 可写 | Bot 长期核心事实、稳定偏好、关键决策 | 记忆写入工具（精炼去重） |
| \`memory/daily/\` | 可写 | 当日会话过程、临时发现、待折叠草稿 | 记忆写入工具（按日追加） |
| \`knowledge/\` — \`host\` | Bot 只读 | 全宿主机通用规范与基础设施说明 | 人工/管理员维护，或走进化提案 |
| \`knowledge/\` — \`team\` | Bot 只读 | 团队共享规程与公共约定 | 人工/团队成员维护，或走进化提案 |
| \`knowledge/\` — \`member\` | Bot 只读 | 个人 Bot 继承的成员偏好与说明 | 成员本人维护（Team Bot 不可读） |
| \`knowledge/\` — \`bot\` | Bot 只读 | 当前 Bot 专属静态参考文档 | 进化提案审批通过后写入 |
| \`SOUL.md\` / \`AGENTS.md\` | 受保护 | Bot 身份、语气、边界与工作手册 | **必须走 \`bot_propose_evolution\`** |
| \`skills/\`（私有 / 宿主） | 仅 2 层 | 可复用多步 SOP（无 team/member 存储层） | 私有 skill 走提案或人工保存 |

## 决策表

| 场景 | 正确动作 | 关键约束 |
| :--- | :--- | :--- |
| 检索已知事实或历史决定 | 优先按 \`bot -> member -> team -> host\` 读取 | 重名歧义时显式传 \`scope\` 与 \`teamSlug\` |
| 记录一次性排障流水 | 写入 \`memory/daily/\` | 避免把临时日志塞进 \`MEMORY.md\` |
| 确认长期稳定规则/偏好 | 精炼写入 \`MEMORY.md\` | 局部修改优先 \`mode="str_replace"\`（精准单次字面量匹配，0/多次命中拒绝）；覆写已有文件前自动保存版本快照至独立目录 \`.memory-snapshots/\`（不进 FTS、不占预算） |
| 发现 \`SOUL.md\` 或 \`AGENTS.md\` 有缺陷 | 调用 \`bot_propose_evolution\` | 提交完整替换稿与理由，等待人工审批 |
| 执行 Hub \`apply_blueprint\` | 先预览 diff + 等用户确认 | 展示变更范围、冲突项与覆盖影响 |
| 执行 Hub \`promote_skill\` | 先预检 + 展示 diff + 等用户确认 | 通过密钥与 PII 预检，绝不跳过拦截 |

## 禁用反模式
- **禁直改受保护层**：禁止直接改写 \`SOUL.md\`、\`AGENTS.md\` 或共享 \`profiles/\`；共享 profile 由人类维护，禁止提交进化提案。
- **禁混淆层数**：禁止假设 \`skills/\` 也有 \`team\`/\`member\` 层（只有 \`knowledge/\` 是 4 层）。
- **禁把密钥写入记忆或知识**：禁止把 API Token、密码、私钥、真实 Cookie 或个人敏感信息写入 \`MEMORY.md\`、\`memory/daily/\` 或提案内容。
- **禁无确认同步 Hub**：禁止跳过 diff 预览与用户确认直接调用 \`apply_blueprint\` / \`promote_skill\`。
- **禁绕过安全预检**：禁止屏蔽、清空或伪造密钥/PII 预检结果以强行推广 skill。
- **禁 Team Bot 读取成员私有记忆/知识**：Team Bot 线程内严格隔离成员私有信息。
`;
