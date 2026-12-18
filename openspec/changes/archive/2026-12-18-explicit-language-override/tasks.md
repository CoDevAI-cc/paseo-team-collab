# 任务清单：explicit-language-override

- [x] 在 `shared/settings.ts` 与 `shared/contracts.ts` 定义并导出 `LanguageOverrideSchema` 与 `SidebarDevicePreferencesSchema.languageOverride`（默认 `"auto"`，`version: 1`）。
- [x] 在 `client/web.ts` 打通 `languageOverride` 持久化、变更订阅与 `getLanguageOverride` / `setLanguageOverride` / `useLanguageOverride`。
- [x] 在 `client/messages.ts` 实现 `useTeamCollabTranslation()` 与 `translateWithLanguageOverride()`，并将全部客户端 UI 组件与 `index.client.tsx` 接入该层。
- [x] 在 `client/settings-screen.tsx`「当前终端 / This device」分区增加「插件界面语言 / Plugin language」双语设置行并显示 `hostLocale`。
- [x] 补齐单元测试与架构不变量守卫（`settings-schema`、`host-registry`、`sidebar-ui-i18n`、`thread-picker-i18n`），并同步 `docs/guide.md` 与 `docs/guide.zh-CN.md`。
- [x] 运行 `npm run check:agent` 与 `npm run preview:verify` 验证通过后归档 OpenSpec。
