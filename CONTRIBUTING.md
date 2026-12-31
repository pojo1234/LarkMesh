# 贡献指南

感谢你愿意为 DoFinch · 松雀做出贡献。请在提交前阅读本指南。

## 开发环境

- Node.js 22.12+
- PostgreSQL 仅用于服务端集成测试，本地开发可直接使用 PGlite
- Yarn 1.x

首次安装：

```bash
yarn install --frozen-lockfile
yarn run check
```

本地预览可用 `yarn dev:web`，桌面版使用 `yarn dev:desktop`。如果需要 PostgreSQL，请按[快速开始](README.md#使用-postgresql)配置，避免覆盖已有 `.env`。

## 开发要求

- 开源仓库是通用能力的上游，只允许从开源版向公司内部项目同步；不得反向同步内部代码、配置、Skill 或部署文档。
- 高内聚、低耦合：规则和状态留在所属模块；设计模式与抽象必须解决实际问题，不按文件行数机械拆分。
- 每个源码模块或类用中文说明职责和边界，单一职责文件不重复描述。新增或修改的业务方法、命名函数必须有中文说明；Session 生命周期、幂等、权限、调度和异常补偿等核心逻辑必须解释业务原因与边界。
- 已有工具和权限能完成的定时报告、提醒、即时通知，通过对话安排，不为每个任务新增计时器或业务分支。
- 修改应保持小而聚焦。
- 新功能优先放在所属模块中，不为单个函数额外创建 Service/Manager。
- 数据库结构变更放入 `packages/database/migrations/`，并说明升级方式。
- 渠道 SDK 和专属工具放在 `packages/core/src/channels/<渠道>/`，跨渠道工具统一放在 `packages/core/src/tools/`。
- Agent 工具需要校验参数、处理错误并保持幂等。
- 不提交 `.env`、密钥、机器人凭据、会话数据或真实业务数据。

## 验证

提交前运行：

```bash
yarn run check
```

涉及机器人渠道或模型网关时，应补充 mock 测试。测试中不要连接真实账号或写入真实业务数据。

PostgreSQL 集成测试只使用显式的 `TEST_DATABASE_URL`（可信本地专用测试库，连接不启用 TLS）。先通过 `DATABASE_URL` 指向该测试库执行 `yarn db:init`，再运行测试；未设置测试连接时只跳过 PostgreSQL 集成测试，PGlite 测试使用独立临时目录。不要使用生产或共享业务库。GitHub CI 会自动创建测试库、运行初始化并执行集成验证。

## 提交规范

提交标题建议使用：

```text
feat: 添加飞书文档能力
fix: 修复定时任务重复执行
refactor: 调整会话绑定结构
docs: 补充部署说明
security: 加固工作区访问
```

提交信息应说明行为变化、影响范围和验证方式。

## Pull Request

请提供：

- 背景与目标；
- 实现方式；
- 影响范围；
- 测试结果；
- 截图或录屏（仅涉及界面或卡片时）；
- 是否存在向后兼容或数据库升级问题。

## 安全问题

请不要在公开 Issue 中提交机器人凭据、模型密钥或可利用的生产环境细节。安全报告方式见 [SECURITY.md](SECURITY.md)。
