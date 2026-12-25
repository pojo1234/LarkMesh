# 配置

服务启动只读取以下五个部署变量。业务配置从 PostgreSQL 加载，旧环境变量和 JSON 文件只供升级脚本使用。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8080` | HTTP 服务端口 |
| `HOST` | `0.0.0.0` | HTTP 监听地址 |
| `DATABASE_URL` | 必填 | PostgreSQL 连接串 |
| `DATABASE_SSL_MODE` | `require` | 校验证书的 TLS；`disable` 仅用于可信本地数据库，.env.example 为本地示例 |
| `LARKMESH_DATA_DIR` | `.data` | 记忆、Session 和工作区根目录 |

## 管理后台

访问 [本机管理后台](http://127.0.0.1:8080/admin)。首次启动默认关闭模型和全部渠道。服务配置按分组保存到 `service_config`，渠道信息按平台保存到 `channel_config`。

| 页面 | 主要设置 | 生效时间 |
|---|---|---|
| 助手设定 | 名称（默认 LarkMesh）、提示词 | 名称重启后，提示词下一轮 |
| 模型 | 开关、提供方、模型 ID、服务地址、API 协议、密钥、思考级别、视觉能力 | 重启后 |
| 语音转写 | 完整 URL、模型、密钥，留空 URL 关闭 | 重启后 |
| Skill 和 Workspace | 默认 Skill 目录为 skills，可选共享工作区和附加技能目录 | 重启后 |
| 渠道状态 | 飞书、企微、钉钉凭据及开关，飞书图片上限默认 8000000 字节，钉钉卡片默认关闭 | 保存后按需重连 |
| 访问权限 | 按渠道设置访问模式、用户和群聊白名单 | 保存后 |

表单不会回显密钥。密钥留空沿用已有值，换机器人 ID 需重新填写。数据库中的密钥没有应用层加密，请限制数据库和备份访问权限。旧页面保存冲突时，刷新并核对新值后再提交。

## 飞书

启用飞书需要应用 ID 和 Secret。未填写机器人 Open ID 时，启动长连接时自动获取。

飞书应用需订阅：

- `im.message.receive_v1`
- `im.chat.member.bot.added_v1`

并按实际能力开通消息、群信息、历史消息、表情、通讯录、文档、云盘、Base 和 Sheets 权限。

## 数据目录

```text
.data/
├── MEMORY.md
├── memory/
├── pi-agent/
├── sessions/
└── workspaces/
```

数据库保存后台配置、会话绑定、群模式、事件幂等、定时任务和运行记录；本地数据目录保存共享记忆、Pi Session、Pi 生成的模型注册表和工作区文件。

## 数据库与启动

`yarn start` 和 `yarn dev` 读取项目根目录的 `.env`。
`yarn db:init` 读取 `.env`；手动执行 Node.js 或 psql 不会自动加载它。初次使用 `yarn db:init` 初始化空 schema，升级见 [迁移说明](../db/migrations/README.md)。

数据库默认启用 TLS 并校验证书。不要在 URL 中混用 `sslmode`、`sslcert`、`sslkey`、`sslrootcert` 等参数，它们可能覆盖连接池的 TLS 设置；本项目统一使用 `DATABASE_SSL_MODE` 配置。私有 CA 可通过 `NODE_EXTRA_CA_CERTS` 添加信任。

当前没有独立的定时调度开关，开启模型和任一有效渠道后会启动调度，启动前核对已有任务和白名单。
