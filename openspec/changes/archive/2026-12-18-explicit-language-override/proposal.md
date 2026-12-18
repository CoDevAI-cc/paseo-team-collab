# 提案：插件显式语言覆盖开关（`languageOverride`）

## 1. 背景

用户 Paseo 应用设置为中文时，部分客户端宿主的 `addScreen` 入口向插件注入的 `locale` 仍为英文标签，导致 Bot 工作台及关联弹窗（如 `ThreadPickerModal`）回退成英文界面。插件侧翻译词条与真实 `PluginTranslationRuntime` 解析链路已在 `bcddde7` 排除缺陷，根因在宿主侧注入；但在上游修复发版前，需要插件侧提供一个显式兜底开关。

## 2. 变更内容

- **设备级配置项**：在 `SidebarDevicePreferencesSchema`（保持 `version: 1` 与 `.catch("auto").default("auto")`）新增 `languageOverride: "auto" | "zh-CN" | "en"`，默认 `"auto"`（继续跟随宿主注入的 `locale`）。
- **统一运行时解析层**：在 [messages.ts](../../../../client/messages.ts) 新增 `useTeamCollabTranslation()` 与 `translateWithLanguageOverride()`，全部 34 个客户端 UI 模块统一经由该层获取 `{ locale, hostLocale, languageOverride, t }`。显式选择 `"zh-CN"` 或 `"en"` 时直接解析内置词典，确保父树求值的 `Modal` 标题与 Portal 内子节点一致切换。
- **设备偏好设置入口**：在 [settings-screen.tsx](../../../../client/settings-screen.tsx)「当前终端 / This device」分区新增 **插件界面语言 / Plugin language** 分段选择器，并在提示文案中展示宿主实际传入的 `hostLocale`，便于排障与上游反馈。
- **测试与文档**：扩展 `tests/thread-picker-i18n.test.tsx`、`tests/settings-schema.test.ts`、`tests/sidebar-ui-i18n.test.ts`、`tests/host-registry.test.ts`，同步更新 `docs/guide.md` 与 `docs/guide.zh-CN.md`。

## 3. 不做清单

- 不修改或升版 `sidebar-device-prefs` 的 `version: 1`。
- 不在插件前端引入第三方 i18n 运行时，不破坏 `@getpaseo/plugin` 宿主模块边界。
