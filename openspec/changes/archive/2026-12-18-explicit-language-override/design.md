# 设计：运行时语言覆盖与设备偏好持久化

## 1. 状态与持久化路径

- `shared/settings.ts` 新增 `LanguageOverrideSchema = z.enum(["auto", "zh-CN", "en"])`，挂入 `SidebarDevicePreferencesSchema`（`scope: "device"`, `version: 1`），异常或缺失值自动回退 `"auto"`，并从 `shared/contracts.ts` 导出。
- `client/web.ts` 将 `languageOverride` 纳入 `SidebarPreferences` 的归一化、相等性比较、增量 diff、本地存储和 `sidebar-device-prefs` 桥接同步，并提供零 `useSettings` 开销的 `getLanguageOverride()` / `setLanguageOverride()` / `useLanguageOverride()`。

## 2. 翻译解析策略

- `client/messages.ts` 预展平 `en.json` 与 `zh-CN.json` 为只读 `Map<string, string>`，按 `i18next` `{{var}}` 语法插值。
- `useTeamCollabTranslation()`：
  - 订阅 `useHostTranslation(messages)` 与 `useLanguageOverride()`。
  - 当 `languageOverride === "auto"` 时，原样返回宿主 `host.locale` 与 `host.t`（保持现有测试与宿主行为零变化）。
  - 当 `languageOverride` 为 `"zh-CN"` 或 `"en"` 时，返回覆盖后的 `locale` 并由预展平词典同步解析，保证 `Modal` `title`（父树求值）与内容区同步切换。
  - 返回 `hostLocale` 供设置页提示实际宿主注入值。
- 仅在各顶层 Surface 挂载处调用 `useEnsureSidebarDeviceSettingsBridge()`（补齐 `AgentCarryoverCard`），避免在高频列表行上挂载 `useSettings` Hook。
