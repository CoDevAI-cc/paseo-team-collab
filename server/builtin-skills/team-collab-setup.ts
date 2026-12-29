export const TEAM_COLLAB_SETUP_SKILL_ID = "team-collab-setup";
export const TEAM_COLLAB_SETUP_SKILL_VERSION = "1.0.0";

export const TEAM_COLLAB_SETUP_SKILL_MARKDOWN = `---
name: team-collab-setup
description: Team Collab 安装配置、Bot 创建、team-collab.json 路由护栏、Hub 绑定与排障指南
when_to_use: 当新团队接入 Team Collab、配置模型路由与并发硬限、绑定 Hub、重载插件或排查常见运行故障时
---

# Team Collab 配置与排障指南

## 触发场景
- 新团队首次建 Bot、配置团队成员名册与权限范围
- 配置或调整 \`team-collab.json\`（模型档位路由与并发上限）
- 绑定或解绑 Hub、排查蓝图同步或 skill 推广阻断
- 执行插件热重载或排查委派卡住、租约过期、SQLite 状态、shell shim 异常

## 常见操作决策表

| 需求 / 故障 | 排查或操作命令 | 检查重点 |
| :--- | :--- | :--- |
| 新团队建 Bot | 在工作台新建 Bot（或 RPC 创建），选合适 \`templateId\` 与 \`scope\` | Team Bot 设 \`teamSlug\` 与 \`maintainerMemberIds\`，默认开 \`safe-auto\` |
| 配置模型路由与并发硬限 | 编辑 \`~/.paseo/plugin-settings/team-collab/team-collab.json\` | 核对 5 档路由（\`fast\`/\`standard\`/\`plan\`/\`review\`/\`max\`）与并发上限字段 |
| 一键同步内置通用 Skills | \`npm run skills:install\`（或 \`--status\` / \`--skip\` / \`--only\`） | 默认跳过用户自定义同名 \`SKILL.md\`；仅 \`--force\` 才覆盖 |
| 绑定 Hub | 在 Bot 配置页绑定 Hub 地址与凭证，先跑 blueprint preview | 确认 \`hubBinding.state === "attached"\` 且未误暴露密钥 |
| 插件热重载 | \`paseo plugin reload team-collab && paseo plugin logs team-collab \\| tail -n 40\` | 确认无启动异常、无 contribution ID 校验失败回滚 |
| 委派卡住（长期 running） | 查委派状态与目标 Agent 日志 / 是否待人工审批 | 核对是否缺 \`confirmed\`、是否回调重试失败、是否子 Agent 已关闭 |
| Gitea 租约过期 / 鉴权失败 | 核查 \`git_gitea\` 会话租约与 Hub 状态 | 重新触发会话鉴权或检查 \`triggeredByMemberId\` 是否为空 |
| SQLite 版本或锁异常 | 检查插件数据目录 SQLite 文件权限、WAL 与 schema 版本 | 禁止手工篡改库表；先备份再排查残留进程占用 |
| Shell 启动脚本 / zdotdir shim 异常 | 检查子进程环境变量与 shim 目录权限 | 确认未被旧环境变量或残留临时目录污染 \`ZDOTDIR\` |

## 初始化检查清单
1. **依赖与环境**：确认 Node \`>= 22.13.0\`，\`paseo plugin ls\` 可看到 \`team-collab\` 正常运行。
2. **权限最小化**：默认 \`guardrails.writePolicy\` 选 \`safe-auto\`，明确 \`allowedProjectKeys\`。
3. **Host 管理员**：跨宿主知识维护与内置 Skills 安装需在 \`hostAdminMemberIds\`（非空时）授权。
4. **Skills 分层**：\`private > host (已启用) > builtin\`；如需禁用单个内置技能，写入 \`disabledBuiltinSkillIds\`。

## 禁用反模式
- **禁在插件热重载前跳过检查**：修改插件源码后未通过 \`typecheck\` / \`lint\` / 定向测试不要直接重载线上 daemon。
- **禁静默覆盖用户 Skill**：禁止在未确认时对自定义 \`SKILL.md\` 盲目传 \`--force\`。
- **禁把明文密钥写进仓库或 \`team-collab.json\`**：凭证一律进 SecretStore，禁止提交到 Git。
- **禁在无确认下改线上 SQLite 或强杀 daemon**：排查前先读日志并备份数据目录。
- **禁把业务私有规程写进内置通用 Skill**：团队特有报价、仓名或巡检参数一律放团队 \`knowledge/\` 或 Bot 私有 \`skills/\`。
`;
