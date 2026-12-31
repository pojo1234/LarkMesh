# 架构

DoFinch 使用 Yarn Workspaces，各工作区包以 `@dofinch/` 为前缀。桌面和服务端共用同一套 Runtime 与管理页面。桌面窗口关闭时，Electron 主进程持有的独立后台进程继续运行。

| 目录 | 边界 |
|---|---|
| `apps/server` | 加载部署配置、监听退出信号、启动和停止 Runtime |
| `apps/desktop` | 主进程管理窗口、托盘、更新和权限弹窗。preload 暴露三个操作，worker 承载 Runtime |
| `apps/web` | 共用的管理后台、Web Chat 和桌面平台适配 |
| `packages/core` | 业务模块、管理 API 和可编程启停的 Runtime |
| `packages/database` | 两种数据库适配器和共享 SQL 迁移 |
| `packages/shared` | 跨进程消息、存储配置类型与目录约定 |
| `deploy` | Dockerfile 和 PostgreSQL Compose 示例 |

`startRuntime(config, options)` 返回实际端口、工作目录和幂等的 `stop()`。调用方等待停止完成后才能重开同一数据库。桌面端使用动态端口和每次启动重新生成的访问令牌。

```mermaid
flowchart LR
    W["松雀桌面版、浏览器"] --> H["Web Chat"]
    H --> A["Pi Agent"]
    F["飞书、企业微信、钉钉"] --> G["各渠道 Gateway"]
    G --> C["会话编排"]
    C --> A
    A --> T["Tools"]
    T --> G
    T --> M["Markdown 记忆"]
    T --> J["任务服务"]
    S["调度器"] --> A
    S --> G
    J --> D[("PGlite / PostgreSQL")]
    S --> D
    C --> D
```

## packages/core/src 模块职责

| 目录 | 职责 |
|---|---|
| runtime.ts / config.ts / config-service.ts | 配置、装配、服务启动关闭 |
| channels/ | 渠道契约、会话标识、连接生命周期和渠道差异 |
| channels/feishu/、channels/wecom/、channels/dingtalk/ | 各自的 SDK、事件解析、消息投递和专属工具 |
| conversation/ | 事件去重、访问检查、会话绑定、引用和附件准备、命令与回复 |
| agent/ | AgentRuntime 契约、Pi 会话和临时 PDF 请求适配 |
| tools/ | 跨渠道的记忆、定时、文件与选择工具，以及统一的工具注册入口 |
| interaction/ | 管理选择请求、超时、取消和回调身份校验 |
| memory/ | Markdown 记忆、来源和检索 |
| scheduled/ | 时间规则、权限、任务领取、执行和投递回执 |
| admin/ | 本机管理后台、访问策略和配置校验 |
| storage.ts、activity.ts | 文件与队列操作、活动摘要 |

渠道将 SDK 回调转换成统一的消息、欢迎事件或选择结果。会话服务通过 AgentRuntime 调用模型。Pi 接收工具工厂和提示词，工具工厂根据当前渠道加载专属工具。业务服务不依赖工具参数定义。

## 执行与状态

普通消息先检查权限，再领取事件。处理失败会释放领取记录。每个会话按顺序准备附件、恢复 Pi 会话并保存新绑定。`/new` 和定时结果写回也使用同一队列。飞书纯文本追问在查记忆前先入队。若能合并到当前回合，由该回合统一回复。若无法合并，追问按原位置执行，后来的重置不会插队。

文件下载后以本地路径交给 Pi。文件工具使用 Pi 当前工作目录，默认使用共享工作区，附件按会话分目录。机器人连接被替换或停用后，旧回合的工具不能再发起新的渠道操作。在线文档由渠道工具读取。PDF 工具使用独立的临时会话，模型未启用视觉能力时直接提示不支持。共享记忆按正文合并，来源按渠道、会话和消息 ID 去重。

调度器只查询已启用且到期的计划。企微和钉钉在领取前和投递前核对机器人及会话，领取前发现不匹配时保留原计划。领取时在一条 SQL 中推进计划并写入运行记录，任一步失败都会回滚。任务在独立会话中运行，投递后将结果追加到原会话。回执按渠道和消息 ID 反查，引用结果时还要检查会话范围。消息已送达后，保存回执失败不会再发送失败通知。

收到关停信号后，服务停止接收新消息和轮询任务，取消卡片等待。已接收的消息和扫描结束后断开渠道，HTTP 请求也结束后再关闭数据库。整个过程最多等待 30 秒。

`packages/database/src/index.ts` 在启动时按配置选择驱动。仓储依赖 `types.ts` 中的查询接口，跨表写入通过事务回调使用同一会话。PostgreSQL 适配器从连接池借用客户端，PGlite 适配器独占本机数据库目录并使用原生事务。两者共用 `packages/database/migrations/` 下的 SQL。应用数据和工作区由 `storage.ts` 与 `workspace.ts` 分别初始化，详见[数据目录](configuration.md#数据目录)。

数据库保存服务配置、渠道配置、会话绑定、群模式、事件领取、任务、运行记录和回执。持久卷保存 MEMORY.md、每日记忆、Session JSONL 和工作区文件。

## 扩展边界

通用工具留在核心，公司日志、工单、内部接口等通过 Skill、CLI 和认证接入。Skill 是操作说明，不是沙箱；需要严格权限或结构化调用时，再增加必要的适配 Tool。

不按行数机械拆文件，不为单个函数增加中间层。业务方法与核心状态逻辑必须有中文注释，见 [贡献指南](../CONTRIBUTING.md)。

当前只有单实例调度，未实现长任务续租与分布式选主。Bash 权限由运行进程和环境决定，提示词不能替代隔离。`/ready` 只展示启用状态，不执行模型请求或真实长连接探测，不能替代端到端验收。
