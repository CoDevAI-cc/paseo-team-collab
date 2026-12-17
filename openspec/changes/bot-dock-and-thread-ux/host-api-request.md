# Paseo 宿主接口需求备忘：Composer `@` 补全与轻量命名服务

在推进 `bot-dock-and-thread-ux`（M3）过程中，插件侧因宿主 SDK 边界限制只能先落地渐进增强方案。建议 Paseo 宿主后续补充以下两项 API，将体验补齐为原生水平。

---

## 一、`PluginComposer` 输入监听与 `@` 补全提供者

### 现状缺口

- 当前 `PluginComposer` 仅暴露 `insertText`、`setPrompt`、`focus` 与 `metadata` 读取，**不提供**输入变更订阅（`onPromptChange`）、光标/选区位置（`selection`）以及提及补全提供者注册接口。
- 结果：用户在输入框手打 `@CTO` 时，无法弹出实时补全列表（展示已挂载 Bot 与可见但未挂载的 Bot）；未挂载的 Bot 只能通过点击 `+ Bot` 按钮弹窗后点 Mention 完成挂载。

### 建议新增接口（客户端插件 API）

1. **输入态读取与事件**：在 `composer` 上下文补充 `selection: { start: number; end: number }` 及订阅（或明确保证在 `prompt` / `selection` 变化时节流触发扩展组件重渲染）。
2. **`registerComposerMentionProvider({ trigger: "@", resolveCandidates(query, ctx), onSelect(candidate, composer) })`**：
   - 插件按输入片段返回候选列表（如 `{ id, label, sublabel, badge: "attached" | "unattached", icon }`）。
   - 由 Paseo 宿主统一渲染贴近光标位置的补全浮层（桌面端 Popover / 移动端 Bottom Sheet），避免每个插件自己处理 React Native 跨端光标坐标与键盘遮挡。
   - 选中未挂载的 Bot 时，允许 `onSelect` 先异步完成 `attach`，再替换 `@query` 为 `@shortName` 或插入标准化提及片段。

---

## 二、向插件暴露轻量标题命名服务

### 现状缺口

- `@getpaseo/plugin` 当前未暴露宿主的 `naming-manager` 轻量命名能力（`agents.ref(id)` 仅提供 `setTitle(title)`）。
- 若插件在每次新建空白 Bot 话题后临时创建一个一次性子 Agent 来生成标题，会带来 1 次额外对话创建开销、数秒响应延迟、Agent 列表短暂抖动以及额外 Token 消耗。
- 因此 M3 默认先采用**确定性首句清洗截取（不超过 24 字）+ 被动采纳宿主异步更新的 `ag.title`**。

### 建议新增接口（服务端插件 API）

在 `paseo.agents`（或 `agents.ref(id)`）暴露轻量单轮标题生成接口，复用宿主既有的小模型命名通道（不进入主会话时间线，不出现在侧栏 Agent 列表中）：

```ts
paseo.agents.suggestTitle(params: {
  agentId?: string;
  messages: ReadonlyArray<{ role: "user" | "assistant"; text: string }>;
  maxChars?: number;
  language?: string;
}): Promise<{ title: string | null }>;
```

或提供 `agents.ref(id).triggerAutoTitle()`，由宿主异步生成好标题并写回 `agent.title` 供插件侧采纳。

### 预期收益

- 插件可在用户首轮对话完成后以 opt-in 开关启用高质量 AI 摘要命名，避免插件各自拉起子 Agent，同时复用宿主的模型配置与成本预算。
