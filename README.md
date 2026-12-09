# LarkMesh

面向飞书/Lark 的本地 Agent 网关。它把飞书消息、会话隔离、Pi SDK、自动任务和 Markdown 共享记忆放在一个常驻 Runtime 中；后续可通过适配器接入 Claude Code、Codex 等 Agent 后端。

## 当前行为

- 私聊按飞书 `chat_id` 建会话；话题群按 `chat_id + thread_id` 建会话；普通群按 `chat_id` 建会话。
- 机器人进入普通群时立即创建群会话并发送欢迎卡片；进入话题群时创建欢迎话题及其会话。
- 私聊直接响应；群聊只响应明确提到机器人的消息，避免监听全群讨论。
- 回复消息并提到机器人时，会通过飞书接口读取最多 10 层引用链；引用图片复用临时视觉请求分析。
- Agent 可按需调用只读 `conversation_history` 工具读取当前群、当前话题或当前私聊的可见历史，历史不写入本地也不自动进入 Pi Session。
- 欢迎、处理状态、回答和错误统一使用飞书 Card 2.0。
- 支持飞书文字、单图及带文字和截图的富文本消息。图片只进入一次临时视觉请求，识别文本才写入长期会话。
- 每个会话绑定一份 Pi JSONL session；`/new` 只更换当前会话，不删除共享记忆。
- 同一会话空闲时使用普通 `prompt`；回答过程中收到追问时使用 `steer`，原问题和追问的回答合并为一条飞书消息。
- 所有会话共享 `$LARKMESH_DATA_DIR/MEMORY.md` 和 `$LARKMESH_DATA_DIR/memory/*.md`。
- Agent 获得 `read`、`bash`，以及受限的 `memory_write`、只读 `memory_search`、绑定当前会话的 `conversation_history` 和固定机器人身份的 `feishu_im` 工具；不注册 Pi 原生 `edit`、`write`，但 `bash` 命令本身仍可修改文件。
- Agent 通过 `scheduled_task` 的 action 统一创建、列出、暂停、恢复、删除或立即执行一次性、固定间隔和 Cron 任务；通过 `scheduled_result` 读取历史执行结果。
- 定时任务使用独立 Pi Session 执行，结果主动推送到创建任务的私聊、群或话题，并作为 `scheduled_result` 回写当前聊天 Session，供用户继续追问。
- 记忆保留飞书消息、会话、话题和发送者来源；相同内容合并来源，daily 知识可晋升为 durable。
- `/remember 内容` 显式写入共享记忆；`/memories [关键词]` 查询记忆。
- `/help` 查看当前命令。
- 标准 Skill 固定放在 `skills/`；配置 `LARKMESH_WORKSPACE_DIR` 与 `LARKMESH_WORKSPACE_SKILLS_DIR` 后，Pi 以该 Workspace 为工作目录并自动发现指定目录内的 Skill。Runtime 不加载个人目录下的 Skill。
- Pi 开放 `read` 和 `bash`，可读取 Workspace 并执行其中的 CLI；这些原生工具不限制绝对路径，且 `bash` 可以改写或删除文件，生产环境必须通过容器权限和飞书可用范围隔离。Pi 原生 `edit`、`write` 和 MCP 工具保持关闭。
- 主动查找飞书用户和发送消息统一调用 `feishu_im`，只使用 Runtime 的机器人凭据；机器人不可见或无权限时直接失败，不降级为本机个人身份。
- 飞书资源统一通过 `feishu_im`、`feishu_content`、`feishu_base`、`feishu_sheets` 操作，固定使用应用身份；`conversation_history` 继续独立绑定当前会话。
- 飞书使用长连接接收消息，不需要对公网暴露事件回调接口。

## 目录与依赖

```text
src/
├── app.ts                 # 装配配置、存储、工具、Agent 和消息入口
├── config.ts              # 环境配置与启动校验
├── agent/                 # 统一运行接口与 Pi SDK 实现
├── conversation/          # 会话绑定、事件去重、消息编排和业务提示词
├── tools/                 # 模型工具：参数协议、调用业务服务、格式化结果
│   ├── feishu/            # IM、文档、云盘、Base、Sheets
│   ├── memory.ts          # 共享记忆读写
│   ├── conversation-history.ts
│   └── scheduled.ts       # 定时任务管理与结果查询
├── feishu/                # 机器人 Client、事件解析、卡片、通讯录及文件传输
├── memory/                # Markdown 记忆存储与检索
├── scheduled/             # 任务规则、调度执行和存储
├── database.ts            # PostgreSQL 存储实现
└── storage.ts             # 数据路径与通用文件存储
```

`app.ts` 负责组装，`conversation` 通过 `AgentRuntime` 调用 Agent；Pi 接收工具工厂和提示词，不直接创建具体业务工具。工具统一放在 `tools/`，飞书工具按资源分目录，共用 `feishu/` 的机器人 Client；任务服务负责时间计算、权限校验和状态变更，Tool 只处理模型参数及返回文本。

编码时优先在所属模块内完成变更：SDK 细节留在对应适配实现，业务服务不依赖 Tool 参数协议，不为单个函数增加一层 Service/Manager。核心方法用中文注释说明业务约束、权限与生命周期；普通赋值不重复注释。新增 Tool 在 `tools/index.ts` 或 `tools/feishu/index.ts` 装配，保留参数校验、错误处理与接口幂等行为。

## 本地运行

要求 Node.js 22.12+，与 Agent Project 标准 Runtime 一致。

```bash
cp .env.example .env
yarn install --frozen-lockfile
yarn run check
yarn start
```

服务始终需要 PostgreSQL，以保证健康检查实例和正式实例使用同一套结构化状态；飞书联调还需启用 Pi/飞书并填写相应配置。

## Runtime 配置

按照 AgentBuild Runtime 接入文档配置：

| 项目 | 值 |
|---|---|
| 镜像 | Agent Project 中心构建 |
| 启动入口 | `agent-project.json` |
| 服务端口 | `8080` |
| 健康检查 | `GET /health` |
| 实例数 | `1` |

创建 `vX.Y.Z` Git Tag 后，中心构建会生成对应的 `X.Y.Z` 镜像。

环境变量放 Runtime 配置，密钥放 Secret：

- 普通环境变量：`PI_ENABLED=true`、`PI_MODEL_PROVIDER`、`PI_MODEL_ID`、`PI_MODEL_BASE_URL`、`PI_MODEL_API`、`FEISHU_ENABLED=true`
- 飞书机器人 Open ID 启动时自动获取；必要时可用 `FEISHU_BOT_OPEN_ID` 覆盖。图片限制可用 `FEISHU_MAX_IMAGE_BYTES` 调整，默认 8 MB
- 图片模型：模型支持视觉时设置 `PI_MODEL_VISION=true`
- Secret：`DATABASE_URL`、`PI_MODEL_API_KEY`、`FEISHU_APP_ID`、`FEISHU_APP_SECRET`
- 助手名称：使用 `AGENT_NAME` 配置，默认 `LarkMesh`
- 数据目录：当前 Runtime 实例挂载了 `/data` 持久卷，设置 `LARKMESH_DATA_DIR=/data/larkmesh`
- Skill 目录：镜像内默认 `/app/skills`；需要覆盖时设置 `LARKMESH_SKILLS_DIR`
- 业务 Workspace：同时设置 `LARKMESH_WORKSPACE_DIR` 和 `LARKMESH_WORKSPACE_SKILLS_DIR`；目录必须已挂载到 Runtime 容器

运行时数据目录结构：

```text
.data/
├── MEMORY.md    # 精简的长期共享业务知识
├── memory/      # 按 YYYY-MM-DD.md 保存的近期观察及旧版兼容记忆
├── pi-agent/    # Pi 模型配置（不写入密钥）
├── sessions/    # Pi JSONL 会话
└── workspaces/  # 各会话工作目录
```

Runtime 的环境变量和 Secret 由平台在实例启动时注入，不需要登录容器手工设置。`/data` 只承载 Markdown 记忆、Pi Session、模型配置和工作区文件；会话绑定、群模式、事件幂等和定时任务不再写入本地 JSON。

数据库初始脚本位于 `db/migrations/`。`conversation_binding`、`feishu_chat`、`feishu_event_claim`、`automation_job` 和 `automation_run` 保存全部结构化运行状态；Markdown 记忆、Pi Session 和文件仍保留在持久化数据卷。

## 目前边界

### 飞书业务工具

| Tool | action |
|---|---|
| `feishu_im` | `search_user`、`resolve_user_email`、`search_chats`、`send_message`、`reply_message`、`send_file`、`download_attachment` |
| `feishu_content` | `resolve`、`read_document`、`list_blocks`、`create_document`、`append_text`、`update_block_text`、`list_files`、`upload_file`、`download_file` |
| `feishu_base` | `resolve`、`list_tables`、`list_fields`、`list_views`、`get_view`、`query_records`、`get_record`、`create_record`、`update_record` |
| `feishu_sheets` | `list_sheets`、`read_range`、`write_range` |

这些工具与普通对话共用同一个机器人 Gateway，定时任务也自动获得这些工具。CLI Skill 的业务规则可以复用，但其中的 CLI 命令、个人身份和快捷命令 JSON 格式不能直接替代 Tool 的参数协议。

资源链接先 `resolve`：Wiki token 不能直接作为文档或 Base token。Base 查询使用官方 `conjunction/conditions` 筛选协议，保留 `has_more/page_token`；视图与手动筛选/排序不能同时传入，避免接口忽略视图后产生错误结论。Base 写入日期使用毫秒时间戳，字段、记录 ID 和选项先从结构查询获取。

文档读写目前支持新版 Docx；创建先返回空文档，再追加正文。追加使用纯文本段落，局部更新只支持不含行内引用的普通文字块，并校验文档版本。电子表格使用真实 `sheet_id!A1:D20` 区域，单次最多10000格，写入矩阵必须与区域一致。尚不支持复杂富文本排版、旧版 Doc、Base 附件字段及权限管理。

文件操作使用配置的 Workspace（未配置时使用运行数据的 workspaces 目录）内的相对路径，父目录须存在；下载不覆盖已有文件，传输上限20MB，消息图片上传上限10MB。下载文件是按需产物，会持久保留在该目录。查人分页读取授权范围，遍历授权部门、子部门和独立用户，按 open_id 去重；姓名、别名和邮箱参与匹配。通讯录只在进程内缓存5分钟，不完整查询缓存30秒，并返回 complete=false 及警告；用户组专属成员暂未展开，也会明确标记范围不完整。最多展示10个候选但返回总匹配数，不把候选截断误报为唯一匹配。其他应用产生的 open_id 不能直接复用。

飞书后台须开通相应的**应用身份** API 权限，并将机器人加入资源的可访问范围。按需开通 Wiki 读取（如 `wiki:node:read`）、Docx 读写、云盘文件读写、Base 记录读写、Sheets 读写、通讯录查询和 IM 文件资源权限。权限不足由接口返回错误，不自动切换到个人身份。现有任意 Bash 能力仍不构成身份隔离。

这是单实例骨架。同一会话的运行中追问由 Pi `steer` 合并处理；数据库为事件处理提供十分钟租约并为定时运行提供幂等键，但长任务续租和调度选主尚未加入。多副本协调、语义向量检索、记忆删除/冲突替换、业务工具和管理后台尚未加入。

飞书应用需要订阅 `im.message.receive_v1` 和 `im.chat.member.bot.added_v1`，并开通机器人发消息、读取群信息、接收机器人进群事件、读取消息资源、读取群历史（`im:message.group_msg`）和添加消息表情回复（`im:message.reactions:write_only`）的权限。收到消息后会先添加 `Typing`，完成时替换为 `DONE`，失败时替换为 `ERROR`；表情权限异常不会阻断正常回复。生产环境使用应用身份和 Runtime Secret，不依赖个人飞书登录态。
