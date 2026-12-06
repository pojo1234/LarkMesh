# xiaoben-runtime

小本的 AgentBuild Runtime 功能骨架。它把飞书消息接入、会话隔离、Pi SDK 会话、`/new` 和 Markdown 共享记忆放在一个常驻 Node.js 进程中。

## 当前行为

- 私聊按飞书 `chat_id` 建会话；话题群按 `chat_id + thread_id` 建会话；普通群按 `chat_id` 建会话。
- 机器人进入普通群时立即创建群会话并发送欢迎卡片；进入话题群时创建欢迎话题及其会话。
- 私聊直接响应；群聊只响应明确提到机器人的消息，避免监听全群讨论。
- 欢迎、处理状态、回答和错误统一使用飞书 Card 2.0。
- 支持飞书文字、单图及带文字和截图的富文本消息。图片只进入一次临时视觉请求，识别文本才写入长期会话。
- 每个会话绑定一份 Pi JSONL session；`/new` 只更换当前会话，不删除共享记忆。
- 所有会话共享 `$XIAOBEN_DATA_DIR/MEMORY.md` 和 `$XIAOBEN_DATA_DIR/memory/*.md`。
- Agent 只获得受限的 `memory_write` 和只读 `memory_search` 工具，可自主把长期知识写入 `MEMORY.md`、把近期观察写入每日 Markdown；不开放 Bash 或任意文件读写。
- 记忆保留飞书消息、会话、话题和发送者来源；相同内容合并来源，daily 知识可晋升为 durable。
- `/remember 内容` 显式写入共享记忆；`/memories [关键词]` 查询记忆。
- `/help` 查看当前命令。
- 标准 Skill 固定放在 `skills/`，可用 `/skill:<name> 问题` 显式调用；Runtime 不加载个人目录下的 Skill。
- Pi 不开放 Bash、任意文件读写或 MCP 工具，只开放受控的共享记忆写入工具。
- 飞书使用长连接接收消息，不需要对公网暴露事件回调接口。

## 本地运行

要求 Node.js 22.12+，与 Agent Project 标准 Runtime 一致。

```bash
cp .env.example .env
yarn install --frozen-lockfile
yarn run check
set -a; source .env; set +a
yarn start
```

未启用 Pi/飞书时服务仍可启动，便于验证 `/health` 和数据目录；飞书联调需要同时启用两者并填写相应配置。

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
- Secret：`PI_MODEL_API_KEY`、`FEISHU_APP_ID`、`FEISHU_APP_SECRET`
- 数据目录：当前 Runtime 实例挂载了 `/data` 持久卷，设置 `XIAOBEN_DATA_DIR=/data/xiaoben-runtime`
- Skill 目录：镜像内默认 `/app/skills`；需要覆盖时设置 `XIAOBEN_SKILLS_DIR`

运行时数据目录结构：

```text
.data/
├── MEMORY.md    # 精简的长期共享业务知识
├── bindings/    # 飞书会话到 Pi session 的绑定
├── chats/       # 群类型缓存（普通群/话题群）
├── dedup/       # 已接收飞书 message_id
├── memory/      # 按 YYYY-MM-DD.md 保存的近期观察及旧版兼容记忆
├── pi-agent/    # Pi 模型配置（不写入密钥）
├── sessions/    # Pi JSONL 会话
└── workspaces/  # 各会话工作目录
```

Runtime 的环境变量和 Secret 由平台在实例启动时注入，不需要登录容器手工设置。当前实例的 `/data` 会跨重启和版本发布保留；重新创建实例或多副本共享时，仍需迁移到外部持久存储。

## 目前边界

这是单实例骨架。消息队列、并发串行化、多副本选主、语义向量检索、记忆删除/冲突替换、业务工具和管理后台尚未加入。飞书长连接要求快速确认，当前收到事件后异步执行；进程在处理过程中崩溃时需要人工重放该消息。

飞书应用需要订阅 `im.message.receive_v1` 和 `im.chat.member.bot.added_v1`，并开通机器人发消息、读取群信息、接收机器人进群事件和读取消息资源的权限。生产环境使用应用身份和 Runtime Secret，不依赖个人飞书登录态。
