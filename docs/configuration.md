# 松雀配置

松雀启动时读取以下部署变量。模型、机器人等业务配置从当前数据库加载。升级至 005 之前使用的模型凭据和机器人 JSON 文件仅供升级脚本导入。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8080` | HTTP 服务端口 |
| `HOST` | 依部署方式 | PGlite 默认监听 127.0.0.1，PostgreSQL 和 Docker 镜像默认监听 0.0.0.0 |
| `DATABASE_DRIVER` | 自动选择 | 可显式指定 `pglite` 或 `postgres`。Docker 镜像预设 `postgres` |
| `DATABASE_URL` | PostgreSQL 必填 | 未指定驱动时，设置此项会选择 PostgreSQL，留空字符串会报错 |
| `DATABASE_SSL_MODE` | `require` | 校验证书的 TLS；`disable` 仅用于可信本地数据库，.env.example 为本地示例 |
| `DOFINCH_DATA_DIR` | 见下表 | 运行数据根目录，包含 Pi 会话、目录授权记录和嵌入式数据库 |
| `DOFINCH_DEFAULT_WORKSPACE` | `~/.dofinch/workspace` | 未指定自定义工作区时使用，Docker 镜像默认使用 `/data/larkmesh/workspace` |

## 从 LarkMesh 升级

先停止旧实例，备份数据库、应用数据目录和工作区。保留现有 `.env` 和启动目录。只升级品牌时，无需导出配置、改名或重建数据库。

- 旧变量 `LARKMESH_DATA_DIR` 和 `LARKMESH_DEFAULT_WORKSPACE` 仍然有效。同一项同时设置新旧变量时，`DOFINCH_*` 优先。要换成新变量名，可保持原路径值不变。
- 未显式指定路径时，松雀会检查旧应用目录（macOS、Windows 为 `LarkMesh`，Linux 为 `larkmesh`）和旧工作区 `~/.larkmesh/workspace`。只有旧目录存在时继续使用原位置。若两套应用目录并存，优先定位含 `database/` 的目录，其次检查 `sessions/`，相同条件下优先新版。新旧工作区并存时默认选新版。不会自动合并数据。
- 旧版默认助手名 `LarkMesh` 会显示为「松雀」。自定义名称保持原样。数据库继续使用原有的 `larkmesh` schema，旧版 PostgreSQL 缺少配置表时请按[迁移说明](../packages/database/migrations/README.md)升级。
- 记忆文件支持混用新旧标记。新增和编辑的记忆块采用 DoFinch 标记，旧版程序可能无法识别。需要回滚时，请一并恢复备份的工作区。
- 启动后先检查「服务配置」中的数据库类型与工作区，再核对会话、记忆和定时任务。若数据看似缺失，请先对照原来的路径、数据库驱动和连接地址。

## 数据目录

| 运行模式 | 默认应用数据目录 |
|---|---|
| PGlite · macOS | `~/Library/Application Support/DoFinch` |
| PGlite · Windows | `%APPDATA%\DoFinch` |
| PGlite · Linux | `$XDG_DATA_HOME/dofinch`，未设置时使用 `~/.local/share/dofinch` |
| PostgreSQL | 启动目录下的 `.data`，数据库由 PostgreSQL 管理 |
| Docker 镜像 | `/data/larkmesh`，需要挂载持久卷 |

`DOFINCH_DATA_DIR` 优先于以上路径。新安装时目录分为两部分。

```text
应用数据目录/
├── database/                 PGlite 数据文件，仅嵌入版
├── sessions/                 Pi 原生会话 JSONL
├── pi-agent/                 Pi 运行配置
├── studio/                   网页会话、用量、托管技能和 MCP 设置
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
  DOFINCH_DATA_DIR="$HOME/.dofinch/preview/data" \
  DOFINCH_DEFAULT_WORKSPACE="$HOME/.dofinch/preview/workspace" \
  corepack yarn start
```

相同应用数据目录只允许一个 PGlite 进程。异常退出后，确认旧进程已结束，等待一分钟再试。备份前正常停服，整份复制应用数据目录和工作区。PostgreSQL 另外需要数据库备份。恢复时尽量保持相同路径，会话绑定可能包含绝对路径。切换驱动不会同步配置或记录，切换工作区也不会复制记忆。

## 管理后台

访问 [本机管理后台](http://127.0.0.1:8080/admin)。首次启动默认关闭模型和全部渠道。服务配置按分组保存到 `service_config`，渠道信息按平台保存到 `channel_config`。

| 页面 | 主要设置 | 生效时间 |
|---|---|---|
| 助手设定 | 名称（默认松雀）、提示词 | 下一轮 |
| 模型 | 开关、提供方、模型 ID、服务地址、API 协议、密钥、思考级别、视觉能力 | 下一轮 |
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

机器人配置、模型和语音转写均可用未保存的表单测试。飞书校验应用和机器人身份，钉钉校验令牌，企微验证长连接或复用在线认证状态。接收消息、事件订阅和业务权限仍需在实际渠道验证。模型发送短请求，转写上传一秒静音 WAV，可能产生费用。

## 飞书

启用飞书需要应用 ID 和 Secret。未填写机器人 Open ID 时，启动长连接时自动获取。

在松雀开启渠道后，到飞书配置长连接并订阅 `im.message.receive_v1`。只有使用进群欢迎时才需要订阅 `im.chat.member.bot.added_v1`。从「渠道状态 → 接入教程」可打开飞书使用手册中对应渠道的权限清单。

## 数据库与启动

`yarn start` 和 `yarn dev` 读取项目根目录的 `.env`。
PGlite 首次启动时自动初始化。PostgreSQL 空库可通过 `yarn db:init` 读取 `.env` 并初始化，升级见[迁移说明](../packages/database/migrations/README.md)。

数据库默认启用 TLS 并校验证书。不要在 URL 中混用 `sslmode`、`sslcert`、`sslkey`、`sslrootcert` 等参数，它们可能覆盖连接池的 TLS 设置；本项目统一使用 `DATABASE_SSL_MODE` 配置。私有 CA 可通过 `NODE_EXTRA_CA_CERTS` 添加信任。

当前没有独立的定时调度开关，开启模型后会启动调度。请在启动前核对已有任务和白名单。
