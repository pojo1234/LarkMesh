# 配置

所有配置通过环境变量注入。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8080` | HTTP 服务端口 |
| `HOST` | `0.0.0.0` | HTTP 监听地址 |
| `AGENT_NAME` | `LarkMesh` | 飞书欢迎卡片和回答中使用的助手名称 |
| `DATABASE_URL` | 必填 | PostgreSQL 连接串 |
| `DATABASE_SSL_MODE` | `require` | 校验证书的 TLS；`disable` 仅用于可信本地数据库，.env.example 为本地示例 |
| `LARKMESH_DATA_DIR` | `.data` | 记忆、Session、配置和工作区根目录 |
| `LARKMESH_SKILLS_DIR` | `skills` | 固定加载的标准 Skill 目录 |
| `LARKMESH_WORKSPACE_DIR` | 空 | 可选业务 Workspace；可单独配置 |
| `LARKMESH_WORKSPACE_SKILLS_DIR` | 空 | Workspace 内允许加载的 Skill 目录 |

## 飞书

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `FEISHU_ENABLED` | `false` | 是否启动飞书长连接 |
| `FEISHU_APP_ID` | 空 | 飞书应用 ID |
| `FEISHU_APP_SECRET` | 空 | 飞书应用密钥 |
| `FEISHU_BOT_OPEN_ID` | 空 | 可选；未设置时启动时自动获取 |
| `FEISHU_MAX_IMAGE_BYTES` | `8000000` | 最大图片字节数 |

`FEISHU_ENABLED=true` 时必须配置应用 ID 和 Secret。

飞书应用需订阅：

- `im.message.receive_v1`
- `im.chat.member.bot.added_v1`

并按实际能力开通消息、群信息、历史消息、表情、通讯录、文档、云盘、Base 和 Sheets 权限。

## Pi Agent

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `PI_ENABLED` | `false` | 是否启用 Agent 模型 |
| `PI_MODEL_PROVIDER` | `aigateway` | 自定义模型 Provider 名称 |
| `PI_MODEL_ID` | 空 | 模型 ID |
| `PI_MODEL_BASE_URL` | 空 | OpenAI-compatible API 地址 |
| `PI_MODEL_API` | `openai-responses` | 支持 responses、completions 或 anthropic messages |
| `PI_MODEL_API_KEY` | 空 | 模型 API Key |
| `PI_THINKING_LEVEL` | `medium` | 推理强度 |
| `PI_MODEL_VISION` | `false` | 是否声明模型支持图片 |

`PI_ENABLED=true` 时必须配置模型 ID、Base URL 和 API Key。

## 数据目录

```text
.data/
├── MEMORY.md
├── memory/
├── pi-agent/
├── sessions/
└── workspaces/
```

数据库保存会话绑定、群模式、事件幂等、定时任务和运行记录；本地数据目录保存共享记忆、Pi Session、模型配置和工作区文件。

## 数据库与启动

`yarn start` 和 `yarn dev` 读取项目根目录的 `.env`。
`yarn db:init` 读取 `.env`；手动执行 Node.js 或 psql 不会自动加载它。初次使用 `yarn db:init` 初始化空 schema，升级见 [迁移说明](../db/migrations/README.md)。

数据库默认启用 TLS 并校验证书。不要在 URL 中混用 `sslmode`、`sslcert`、`sslkey`、`sslrootcert` 等参数，它们可能覆盖连接池的 TLS 设置；本项目统一使用 `DATABASE_SSL_MODE` 配置。私有 CA 可通过 `NODE_EXTRA_CA_CERTS` 添加信任。

当前没有独立的定时调度开关，模型和飞书同时启用会启动调度；启动前核对已有任务。没有应用内用户/群白名单，应通过飞书应用可用范围和部署环境限制使用者。
