# 架构

LarkMesh 是单进程 Runtime，启动入口装配依赖，业务编排、SDK 适配和工具协议分别维护。当前只实现 Pi 后端。

```mermaid
flowchart LR
    F["飞书"] --> G["Gateway"]
    G --> C["会话编排"]
    C --> A["Pi Agent"]
    A --> T["Tools"]
    T --> G
    T --> M["Markdown 记忆"]
    T --> J["任务服务"]
    S["调度器"] --> A
    S --> G
    J --> D[("PostgreSQL")]
    S --> D
    C --> D
```

## 模块职责

| 目录 | 职责 |
|---|---|
| app.ts / config.ts | 配置、装配、服务启动关闭 |
| agent/ | AgentRuntime 契约、Pi Session 和 SDK 适配 |
| conversation/ | 消息编排、绑定、引用链、历史读取、事件幂等和提示词 |
| tools/ | 模型工具、Schema 和返回结果；飞书工具位于 feishu/ |
| feishu/ | Client、事件、卡片、通讯录与文件传输 |
| memory/ | Markdown 记忆、来源和检索 |
| scheduled/ | 时间规则、权限、状态、调度和存储 |
| database.ts / storage.ts | 连接池、通用文件操作与路径 |

业务编排通过 AgentRuntime 调用后端，不引用 Pi 实现。Pi 接收工具工厂和提示词，不导入具体业务 Tool。Tool 调用业务服务，服务不反向依赖 Tool Schema。飞书操作共享机器人 Client。

## 执行与状态

普通消息先授权，再去重、解析 Scope、引用和图片。Agent 按需调用历史、记忆或资源工具，以卡片返回。空闲使用 prompt，执行中追问使用 steer，工具通过 getter 获取最新来源。dispose 释放运行资源，持久化 Session 仍保留。

定时任务由对话写入数据库，到期使用独立 Session。结果推送创建会话并回写聊天上下文。任务指令必须包含执行所需信息，独立执行不会自动拥有完整原聊天历史。

PostgreSQL 保存会话绑定、群模式、事件领取、任务及运行/交付记录；持久卷保存 MEMORY.md、每日记忆、Session JSONL、模型配置和 Workspace。

## 扩展边界

通用工具留在核心，公司日志、工单、内部接口等通过 Skill、CLI 和认证接入。Skill 是操作说明，不是沙箱；需要严格权限或结构化调用时，再增加必要的适配 Tool。

不按行数机械拆文件，不为单个函数增加中间层。业务方法与核心状态逻辑必须有中文注释，见 [贡献指南](../CONTRIBUTING.md)。

当前只有单实例调度，未实现长任务续租与分布式选主。Bash 权限由运行进程和环境决定，提示词不能替代隔离。`/ready` 只展示启用状态，不执行模型请求或真实长连接探测，不能替代端到端验收。
