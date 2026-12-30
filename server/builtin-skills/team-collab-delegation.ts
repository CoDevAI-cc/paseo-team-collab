export const TEAM_COLLAB_DELEGATION_SKILL_ID = "team-collab-delegation";
export const TEAM_COLLAB_DELEGATION_SKILL_VERSION = "1.0.0";

export const TEAM_COLLAB_DELEGATION_SKILL_MARKDOWN = `---
name: team-collab-delegation
description: 跨 Bot 委派与 bot_dispatch_agent 非交互派发规程，避免乱拆单、环路与绕过路由
when_to_use: 当需要调用 team_bot_delegate 或 bot_dispatch_agent 把任务交给其他 Bot 或工作区 Agent 时
---

# 跨 Bot 委派与派发规程

## 触发场景
- 准备调用 \`team_bot_delegate\` 交给其他 Bot 处理子任务、审方案或做决策
- 准备调用 \`bot_dispatch_agent\` 向现有 Agent 发追单或在工作区新建 Agent
- 收到上游委派（含 \`delegationId\` / \`depth\`）并考虑是否继续下派
- 在 Bot 线程内遇到需要并行处理或独立审查的请求

## 决策表

| 场景 | 正确动作 | 关键参数 / 约束 |
| :--- | :--- | :--- |
| 单轮问答、读文件、小改可直接完成 | 本会话直接完成 | 不拆单，不调委派工具 |
| 需其他 Bot 专长（审方案 / 审改动 / 决策） | 调用 \`team_bot_delegate\` | 传清晰 \`task\`、\`title\`（6–24 字）和 \`intent\`（\`task\`/\`review_plan\`/\`review_changes\`/\`decision\`） |
| 跨工作区或非交互子任务执行 | 调用 \`bot_dispatch_agent\` | 新建传 \`action="create"\`；指定已允许的 \`workspaceId\`；可选传 \`recipe\`（\`<recipeId>@v<N>\` 走 Hub 只读缓存解析并回退，或 \`adhoc:<短名>\`；兼容 \`labels.recipe\`），任务 \`progressNote\` 或独立评审委派完成结果中的 \`SCORE:\` 行会自动解析落库并触发 Hub 上报 |
| 对同一任务追单或补充上下文 | 复用原任务通道 | 追单必传 \`taskId\`，避免产生重复工单 |
| 仅发送状态同步或提醒，不产生跟踪任务 | 显式关闭建单 | 传 \`trackTask: false\` |
| 下游 Bot 执行时间长或待人工审批 | 依赖异步回调 | 直接返回并等待 \`[Bot Result]\`，不轮询刷屏 |
| 当前委派链已达 \`depth = 2\` 或目标在 \`delegationChain\` 中 | 立即停止下派 | 在本层完成或回报上游，必要时升级给用户 |
| 需要把改动交给其他目录独立执行 | 只派发边界清晰的子任务 | 明确输入、交付物、验收命令与写权限范围 |

## 派发前自检
1. **目标匹配**：用 \`team_bot_list\` 确认目标 Bot 在当前允许列表中，且具备所需工具/权限。
2. **上下文完整**：附关键文件路径、约束与验证要求，不甩一句“你看着办”。
3. **写权限对齐**：遵守当前 Bot \`guardrails.writePolicy\` 与 \`allowedProjectKeys\`，\`confirm\` 模式须先获得用户确认。
4. **防重复派发**：发起前确认同一 \`taskId\` 没有正在运行且未卡住的相同委派。

## 禁用反模式
- **禁绕过路由**：在 Bot 线程或派发子会话内，禁止调用原生 \`invoke_subagent\`、\`define_subagent\`、\`swarm\`、\`run_workflow\`。
- **禁乱拆单**：禁止把一个 3 分钟能完成的小任务拆给多个 Bot 串行接力。
- **禁环路与超深**：禁止 A 派 B 再派 A，禁止突破 \`depth = 2\` 上限。
- **禁丢 \`taskId\` 追单**：禁止在续做原任务时不传 \`taskId\`，导致任务台账裂成多张孤立单。
- **禁把纯通知建成任务**：禁止发进度通知或回执时漏传 \`trackTask: false\`。
- **禁伪造授权**：禁止在未获用户确认时自行传 \`confirmed: true\` 绕过人工审批门禁。
`;
