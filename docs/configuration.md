# 配置

服务启动读取以下部署变量。业务配置从当前数据库加载，旧环境变量和 JSON 文件只供升级脚本使用。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8080` | HTTP 服务端口 |
| `HOST` | 依部署方式 | PGlite 默认监听 127.0.0.1，PostgreSQL 和 Docker 镜像默认监听 0.0.0.0 |
| `DATABASE_DRIVER` | 自动选择 | 可显式指定 `pglite` 或 `postgres`。Docker 镜像预设 `postgres` |
| `DATABASE_URL` | PostgreSQL 必填 | 未指定驱动时，设置此项会选择 PostgreSQL，留空字符串会报错 |
| `DATABASE_SSL_MODE` | `require` | 校验证书的 TLS；`disable` 仅用于可信本地数据库，.env.example 为本地示例 |
| `LARKMESH_DATA_DIR` | 见下表 | 运行数据根目录，包含 Pi 会话、目录授权记录和嵌入式数据库 |
| `LARKMESH_DEFAULT_WORKSPACE` | `~/.larkmesh/workspace` | 未指定自定义工作区时使用，Docker 镜像默认使用 `/data/larkmesh/workspace` |

## 数据目录

| 运行模式 | 默认应用数据目录 |
|---|---|
| PGlite · macOS | `~/Library/Application Support/LarkMesh` |
| PGlite · Windows | `%APPDATA%\LarkMesh` |
| PGlite · Linux | `$XDG_DATA_HOME/larkmesh`，未设置时使用 `~/.local/share/larkmesh` |
| PostgreSQL | 启动目录下的 `.data`，数据库由 PostgreSQL 管理 |
| Docker 镜像 | `/data/larkmesh`，需要挂载持久卷 |

`LARKMESH_DATA_DIR` 优先于以上路径。新安装时目录分为两部分。

```text
应用数据目录/
├── database/                 PGlite 数据文件，仅嵌入版
├── sessions/                 Pi 原生会话 JSONL
├── pi-agent/                 Pi 运行配置
├── workspace-grants-*.json   按工作区保存的长期授权
└── .workspace-memory-v1      旧记忆迁移标记

工作区/
├── MEMORY.md                 长期共享记忆
├── memory/                   每日记忆
├── attachments/              消息附件
├── outputs/                  工作成果
├── projects/                 项目文件
├── skills/                   工作区技能
└── temp/                     临时文件
```

已有 PostgreSQL 配置时，可在 macOS 或 Linux 运行下列命令单独试用。它覆盖本次进程的部署变量，不修改项目的 .env，也不会读取 PostgreSQL 的模型、机器人或任务。

```bash
DATABASE_DRIVER=pglite HOST=127.0.0.1 PORT=8081 \
  LARKMESH_DATA_DIR="$HOME/.larkmesh/preview/data" \
  LARKMESH_DEFAULT_WORKSPACE="$HOME/.larkmesh/preview/workspace" \
  corepack yarn start
```

相同应用数据目录只允许一个 PGlite 进程。异常退出后，确认旧进程已结束，等待一分钟再试。备份前正常停服，整份复制应用数据目录和工作区。PostgreSQL 另外需要数据库备份。恢复时尽量保持相同路径，会话绑定可能包含绝对路径。切换驱动不会同步配置或记录，切换工作区也不会复制记忆。

## 管理后台

访问 [本机管理后台](http://127.0.0.1:8080/admin)。首次启动默认关闭模型和全部渠道。服务配置按分组保存到 `service_config`，渠道信息按平台保存到 `channel_config`。

| 页面 | 主要设置 | 生效时间 |
|---|---|---|
| 助手设定 | 名称（默认 LarkMesh）、提示词 | 名称重启后，提示词下一轮 |
| 模型 | 开关、提供方、模型 ID、服务地址、API 协议、密钥、思考级别、视觉能力 | 重启后 |
| 语音转写 | 完整 URL、模型、密钥，留空 URL 关闭 | 重启后 |
| Skill 和 Workspace | 默认 Skill 目录为 skills，可设置工作目录、文件权限和附加技能目录 | 重启后 |
| 渠道状态 | 飞书、企微、钉钉凭据及开关，飞书图片上限默认 8000000 字节，钉钉卡片默认关闭 | 保存后按需重连 |
| 访问权限 | 按渠道设置访问模式、用户和群聊白名单 | 保存后 |

表单不会回显密钥。密钥留空沿用已有值，换机器人 ID 需重新填写。数据库中的密钥没有应用层加密，请限制数据库和备份访问权限。旧页面保存冲突时，刷新并核对新值后再提交。

## 工作区与授权

同一个实例共享工作区。长期记忆写入 `MEMORY.md`，每日记忆写入 `memory/`，附件放在 `attachments/`，建议将成果放在 `outputs/`，临时文件放在 `temp/`。首次升级从运行目录复制旧记忆并保留原文件，同名内容冲突时需手动合并。以后切换工作区不会自动搬迁数据。备份时请同时保留运行目录、工作区和数据库。

默认允许工作区内读写。外部文件通过 read、list_files、write 申请，管理员在「服务配置 → Workspace」查看来源、文件和目录，可拒绝、允许本次操作、授权当前会话或长期授权。90 秒未处理自动拒绝。会话授权在进程重启后失效，长期目录授权对该工作区所有会话生效。可以主动添加外部只读目录或撤销授权。只读模式禁止写入、保存附件和更新记忆。

外部授权仅作用于文件工具。受限 Bash 需要 macOS sandbox-exec 或 Linux /usr/bin/bwrap，系统不支持时命令会失败。完全访问模式使用进程原有 Bash 权限。请限制操作系统账号、文件挂载和渠道白名单，尤其要保护运行目录和密钥。Web Chat 调试不开放这些文件工具。

## 连接测试

机器人配置、模型和语音转写均可用未保存的表单测试。飞书校验应用和机器人身份，钉钉校验令牌，企微验证长连接或复用在线认证状态。接收消息、事件订阅和业务权限仍需在实际渠道验证。模型发送短请求，转写上传一秒静音 WAV，可能产生费用。各渠道教程链接可填入 `apps/web/src/console.js` 的 `setupGuides`，留空时隐藏。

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
`yarn db:init` 读取 `.env`；手动执行 Node.js 或 psql 不会自动加载它。初次使用 `yarn db:init` 初始化空 schema，升级见 [迁移说明](../packages/database/migrations/README.md)。

数据库默认启用 TLS 并校验证书。不要在 URL 中混用 `sslmode`、`sslcert`、`sslkey`、`sslrootcert` 等参数，它们可能覆盖连接池的 TLS 设置；本项目统一使用 `DATABASE_SSL_MODE` 配置。私有 CA 可通过 `NODE_EXTRA_CA_CERTS` 添加信任。

当前没有独立的定时调度开关，开启模型和任一有效渠道后会启动调度，启动前核对已有任务和白名单。
