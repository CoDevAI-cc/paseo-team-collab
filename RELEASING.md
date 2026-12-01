# 版本与 Tag 发布规范 (Versioning & Release Rules)

本项目遵循语义化版本（SemVer 2.0.0）与 Paseo 插件市场（Paseo Registry）发布规范。

## 1. 版本号与 Git Tag 规则

- **`package.json` 版本号**：严格采用 `MAJOR.MINOR.PATCH`（如 `0.1.0`、`0.1.1`、`0.2.0`），预发布版本使用连字符后缀（如 `0.2.0-rc.1`）。
  - `PATCH`：向后兼容的缺陷修复、文档或视觉微调（如 `v0.1.1`）。
  - `MINOR`：向后兼容的新增功能、RPC 或 UI 视图增强（如 `v0.2.0`）。
  - `MAJOR`：破坏性协议变更、设置 Schema 不兼容升级或最低运行时跃迁（如 `v1.0.0`）。
- **Git Tag 命名**：统一使用小写 `v` 前缀对应 `package.json` 中的 `version`，即 `vX.Y.Z`（例如 `package.json` 为 `"0.1.0"` 时，Tag 必须为 `v0.1.0`）。
- **提交与标签绑定**：每次发版使用独立的版本提交（如 `chore(release): v0.1.1` 或 `Release 0.1.1`），同步更新 `package.json`、`README.md` / `README.zh-CN.md` 版本徽章，并在该提交上打附注标签：

```bash
git tag -a v0.1.1 -m "Release v0.1.1"
git push origin main v0.1.1
```

- **Tag 一致性校验**：推送 `v*` Tag 会自动触发 [`.github/workflows/release.yml`](./.github/workflows/release.yml)，校验 Tag 格式符合 `^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$` 且 `tag === "v" + package.json.version`，通过全量校验后生成 GitHub Release 并附带 `.tgz` 分发包。
- **注册表 pin（git 源插件，手动）**：Paseo Registry 对 git 源插件只记录**审核通过时的 commit 快照**（`artifact.commit`），之后再 bump 版本、打 Tag 对注册表完全不可见；只有 npm 源才有自动更新 PR。因此**顺序必须是：先 `git push origin main vX.Y.Z`，再到 `getpaseo/plugins` 仓库提交或更新审核 PR，并在请求中显式写明目标 ref `vX.Y.Z`**。注册表没有独立的 version 字段，插件 UI 显示的版本完全由 pin 的 commit 对应的 `package.json` 派生。推送 Tag 后 `release.yml` 会运行 `npm run registry:check` 并在 pin 落后时给出 warning。

## 2. Paseo 兼容性与 Schema 演进规则

- **`requirements.paseo`**：在 [`paseo-plugin.json`](./paseo-plugin.json) 中仅声明经验证的最低 Paseo 版本下限（当前为 `>=0.17.3`），不预设无依据的版本上限；仅当确认上游某版本存在破坏性变更时才补充上界。
- **Settings 与 SQLite 演进**：已发布版本的宿主机设置（`teamCollabSettings`）与设备设置（`sidebarDevicePreferencesSettings`）须保持向后兼容；新增可选字段提供 `.catch().default()` 回退，破坏性字段变更须递增 Schema 版本并编写迁移逻辑。
- **零外部运行时依赖**：所有 `client/`、`server/`、`shared/` 代码仅允许引用 `@getpaseo/plugin*`、`react`、`react-native`、`zod`、`@tanstack/react-query` 与服务端 `node:*` 内置模块（由 `tests/host-modules.test.ts` 自动化守卫）。

## 3. 图标、截图与安全保密规则

- **图标规范**：
  - `assets/logo.svg`（128×128 矢量图标，用于 README 与文档展示）
  - `assets/logo-mono.svg`（单色矢量图标）
  - `assets/logo.png`（512×512 PNG，由 `paseo-plugin.json` 的 `"icon"` 字段引用，满足 Paseo Registry 要求）
- **截图安全保密**：
  - 所有文档与插件市场截图必须通过 `npm run preview` 基于 [`preview/showcase.ts`](./preview/showcase.ts) 中的**全虚构脱敏数据**（`acme` 示例仓库、`mac-studio-01` / `linux-runner-eu` 示例节点、`*.acme.example` 示例邮箱、`ghp_••••••9f2a` 假掩码）生成，保存在 `assets/screenshots/`。
  - **严禁**直接截取真实生产环境、个人工作区、内部域名、真实成员邮箱、真实宿主机名或未脱敏凭据。
  - `tests/manifest-assets.test.ts` 会自动扫描 `preview/`、`assets/*.svg` 与文档中的非示例主目录路径和真实凭据格式，校验虚构数据白名单、打包清单完整性以及 `preview/showcase.ts` 与 Zod RPC 契约一致性。
- **OVERVIEW 合规性**：`OVERVIEW.md` 与 `OVERVIEW.zh-CN.md` 专供 Paseo 插件市场详情页使用，禁止出现 `paseo plugin add`、`npm install`、`npm i` 命令、徽章或更新日志。

## 4. 发版前检查清单

```bash
npm run typecheck
npm run lint
npm run format:check
npm test
npm run pack:check
```

## 5. 发版后：注册表 pin 与宿主机更新

```bash
# 1. 注册表 pin 必须与 Tag 一致（package.json ↔ origin tag ↔ registry artifact.commit）
npm run registry:check

# 2. 不一致时：在 getpaseo/plugins 审核 PR 中回复目标 ref（如 v0.1.1）请求重新 pin，然后重跑检查

# 3. 各宿主机更新并重载
paseo plugin update team-collab
paseo plugin reload team-collab
paseo plugin logs team-collab
```

- 从 **git 源安装切换为 registry 安装之前**，先运行 `npm run registry:check`；注册表 pin 落后于 Tag 时切换会静默降级。
- `paseo plugin ls` 不显示版本号；确认宿主机实际运行的版本请查看插件 checkout 的 `git describe --tags` 或 `package.json`。
