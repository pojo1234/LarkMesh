# xiaoben-runtime

小本的 AgentBuild Runtime 功能骨架。它把飞书消息接入、会话隔离、Pi SDK 会话、`/new` 和 Markdown 共享记忆放在一个常驻 Node.js 进程中。

## 当前行为

- 私聊按飞书 `chat_id` 建会话；话题群按 `chat_id + thread_id` 建会话；普通群按 `chat_id` 建会话。
- 私聊直接响应；群聊只响应明确提到机器人的消息，避免监听全群讨论。
- 支持飞书文字、单图及带文字和截图的富文本消息。图片只进入一次临时视觉请求，识别文本才写入长期会话。
- 每个会话绑定一份 Pi JSONL session；`/new` 只更换当前会话，不删除共享记忆。
- 所有会话共享 `$XIAOBEN_DATA_DIR/memory/*.md`。
- `/remember 内容` 显式写入共享记忆；`/memories [关键词]` 查询记忆。
- `/help` 查看当前命令。
- 标准 Skill 固定放在 `skills/`，可用 `/skill:<name> 问题` 显式调用；Runtime 不加载个人目录下的 Skill。
- Pi 首版不开放 Bash、文件读写或 MCP 工具，只做对话。
- 飞书使用长连接接收消息，不需要对公网暴露事件回调接口。

## 本地运行

要求 Node.js 22.19+。

```bash
cp .env.example .env
npm ci
npm run check
set -a; source .env; set +a
npm run build
npm start
```

未启用 Pi/飞书时服务仍可启动，便于验证 `/health` 和数据目录；飞书联调需要同时启用两者并填写相应配置。

## Runtime 配置

按照 AgentBuild Runtime 接入文档配置：

| 项目 | 值 |
|---|---|
| 镜像 | 使用仓库 `Dockerfile` 构建 |
| 启动入口 | `npm start` |
| 服务端口 | `8080` |
| 健康检查 | `GET /health` |
| 持久化目录 | `/data/project/xiaoben-runtime` |
| 实例数 | `1` |

镜像默认执行 `npm start`；如果平台需要显式填写启动命令，也填写 `npm start`。

Agent Pod 中由 `make start` 先编译 TypeScript，再启动服务；`beta` 和 `master` 分支分别生成测试和正式镜像。

环境变量放 Runtime 配置，密钥放 Secret：

- 普通环境变量：`PI_ENABLED=true`、`PI_MODEL_PROVIDER`、`PI_MODEL_ID`、`PI_MODEL_BASE_URL`、`PI_MODEL_API`、`FEISHU_ENABLED=true`
- 飞书配置：`FEISHU_BOT_OPEN_ID`；图片限制可用 `FEISHU_MAX_IMAGE_BYTES` 调整，默认 8 MB
- 图片模型：模型支持视觉时设置 `PI_MODEL_VISION=true`
- Secret：`PI_MODEL_API_KEY`、`FEISHU_APP_ID`、`FEISHU_APP_SECRET`
- 数据目录：`XIAOBEN_DATA_DIR=/data/project/xiaoben-runtime`
- Skill 目录：镜像内默认 `/app/skills`；需要覆盖时设置 `XIAOBEN_SKILLS_DIR`

持久盘内容：

```text
/data/project/xiaoben-runtime/
├── bindings/    # 飞书会话到 Pi session 的绑定
├── dedup/       # 已接收飞书 message_id
├── memory/      # 全局共享 Markdown 记忆
├── pi-agent/    # Pi 模型配置（不写入密钥）
├── sessions/    # Pi JSONL 会话
└── workspaces/  # 各会话工作目录
```

Runtime 的环境变量和 Secret 由平台在 Pod 启动时注入，不需要登录容器手工设置。发布新镜像不会依赖个人机器环境；只要仍挂载同一持久盘，上述状态可以跨进程和 Pod 重启保留。

## 目前边界

这是单实例骨架。消息队列、并发串行化、多副本选主、自动提炼/冲突合并记忆、业务工具和管理后台尚未加入。飞书长连接要求快速确认，当前收到事件后异步执行；进程在处理过程中崩溃时需要人工重放该消息。

飞书应用需要订阅 `im.message.receive_v1`，并开通机器人收发消息和读取消息资源的权限。生产环境使用应用身份和 Runtime Secret，不依赖个人飞书登录态。
