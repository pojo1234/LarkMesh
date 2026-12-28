<p align="center">
  <img src="docs/assets/banner.png" alt="LarkMesh — Conversations into action" width="100%">
</p>

<p align="center">
  <strong>让飞书对话成为行动入口。</strong><br>
  自托管 Agent Runtime · 共享记忆 · 对话安排任务 · 可配置 Skill
</p>

<p align="center">
  <a href="https://github.com/pojo1234/LarkMesh/actions/workflows/ci.yml"><img src="https://github.com/pojo1234/LarkMesh/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0f766e" alt="MIT"></a>
  <img src="https://img.shields.io/badge/Node.js-22.12%2B-0f766e" alt="Node.js 22.12+">
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="docs/configuration.md">配置</a> ·
  <a href="docs/deployment.md">部署</a> · <a href="docs/architecture.md">架构</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

LarkMesh 把飞书消息、Pi Agent、业务工具和定时执行放在一个常驻进程中。在私聊、群聊或话题里提问、分析截图、查询文档，也可以直接安排后续任务。

> 每个工作日北京时间 18 点，读取这张需求表，汇总负责人为张三的未完成事项，按优先级整理后发到当前群。

**已有工具和权限能完成的任务，直接通过对话安排，无需逐项编写业务代码。** Agent 创建持久化任务，到期独立执行并推送结果；缺少来源、时间或收件人时先追问。以实际创建成功并返回任务 ID 为准。

## 可以做什么

| 能力 | 试着这样说 |
|---|---|
| 问答与上下文 | “总结当前话题的结论和待办。” |
| 引用与图片 | 引用截图并 @机器人：“看看这个报错是什么意思。” |
| 文档与表格 | “读取这张表，找出未完成的高优先级任务。” |
| 消息与报告 | “把这份总结发送给李四，他的邮箱是……” |
| 定时执行 | “10 分钟后提醒我开会，只执行一次。” |
| 共享记忆 | “记住：预约取消后的退款规则是……” |
| 工作区与 Skill | “使用配置的日志查询 Skill，分析这个 Trace ID。” |

私聊按聊天隔离，普通群共享一个会话，话题群按话题隔离。执行中追问使用 steer 合并处理；`/new` 更换当前上下文，不清除共享知识。历史按需读取，引用最多追溯 10 层。

当前后端为 **Pi SDK**，Claude Code、Codex 尚未接入。公司专属能力需要先配置 Skill、CLI、网络和认证，不会仅凭自然语言获得访问权限。

## 桌面版与服务端

同一仓库提供 Electron 桌面版和独立 Node.js 服务，两者共用管理后台、Pi、机器人和定时任务。桌面版默认使用本机 PGlite，关掉窗口后后台仍会运行。通过托盘的「退出 LarkMesh」可完全关闭。

| 命令 | 用途 |
|---|---|
| `yarn start` | 启动服务端，读取项目 .env |
| `yarn dev:web` | 在 8081 端口预览管理后台，使用独立的 .data/preview 目录 |
| `yarn dev:desktop` | 编译并打开开发版，使用独立的 LarkMesh-dev 目录 |
| `yarn build:server` | 编译服务端，运行 `node dist/apps/server/src/main.js` |
| `yarn build:desktop` | 为当前系统构建安装包，输出至 release/ |

参阅[桌面开发与测试包](docs/desktop.md)及[仓库分层](docs/architecture.md)。

## 快速开始

需要 **Node.js 22.12+ 和 Yarn 1.x**。个人使用可直接启动，PGlite 首次运行会自动建库。

```bash
git clone https://github.com/pojo1234/LarkMesh.git
cd LarkMesh
corepack yarn install --frozen-lockfile
corepack yarn start
```

没有配置数据库时，服务只监听本机，数据写入[系统用户数据目录](docs/configuration.md#数据目录)。打开 [管理后台](http://127.0.0.1:8080/admin)，在服务配置中可以看到当前数据库。已有 `DATABASE_URL` 的部署继续使用 PostgreSQL，连接失败时直接报错。切换驱动不会自动迁移数据库。

### 使用 PostgreSQL

长期部署可使用 PostgreSQL 16+。以下命令仅供新安装使用。已有数据库可跳过 Compose 并修改连接配置，保留已有的 .env 和数据目录。

```bash
cp .env.example .env
docker compose -f deploy/compose.yaml up -d --wait db
corepack yarn db:init
corepack yarn start
```

默认示例关闭飞书、模型和调度。访问 `http://localhost:8080/health` 应返回 `{"status":"ok"}`。`db:init` 自动读取项目 .env，仅用于空 schema 的首次初始化，拒绝重复执行。

### 接上模型和飞书

新库请打开 [本机管理后台](http://127.0.0.1:8080/admin)，在「服务配置」中填写并测试模型连接，启用模型并保存，重启服务。在「渠道状态」中配置飞书 App ID 和 App Secret，核对访问权限后开启渠道。已有部署请先按[迁移说明](packages/database/migrations/README.md)导入旧配置。

飞书使用长连接，无需公网事件回调。事件订阅和应用权限见下方[渠道权限清单](#渠道权限清单)。群内须 @机器人，图片分析还需视觉模型并开启「视觉能力」。

启用模型和飞书时会同时启动调度，已有到期任务也会被执行。首次联调应使用独立测试数据库，启动前核对已有任务；当前开源版没有独立调度开关。

## 渠道权限清单

先按「基础对话」开通自己使用的渠道。附件、历史、通讯录、文档、表格和卡片按需启用。平台的 API 权限决定应用能调用哪些接口，通讯录授权范围和文件协作权限决定能访问哪些数据。

### 飞书

在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，添加机器人，在「权限管理」申请**应用身份**权限，在「事件与回调」选择长连接。配置后发布应用版本，设置可用范围，并将机器人加入要使用的群。

| 当前功能 | 开通项目 |
| --- | --- |
| 基础对话、主动消息和定时结果 | 订阅「接收消息」`im.message.receive_v1` 和「机器人进群」`im.chat.member.bot.added_v1`。开启以应用身份发消息 `im:message:send_as_bot`。按使用场景开启读取发给机器人的单聊消息 `im:message.p2p_msg:readonly`、读取群聊中 @机器人的消息 `im:message.group_at_msg:readonly` |
| 读取引用原文、群聊历史和话题上下文 | 消息读取 `im:message:readonly`。需要读取未 @ 机器人的群消息时，开通群消息权限 `im:message.group_msg`，并确保机器人已在该群 |
| 查询群信息、按名称搜群 | 获取群组信息 `im:chat:read`，并确认目标群对机器人可见 |
| 图片、文件和语音附件 | 获取与上传图片或文件资源 `im:resource` |
| 回复卡片进度与表情反馈 | 更新消息 `im:message:update`、添加与删除消息表情回复 `im:message.reactions:write_only` |
| 会话内单选 | 在「回调配置」添加「卡片回传交互」`card.action.trigger`，通过长连接接收 |
| 按姓名查联系人、按邮箱定位 | 开通获取通讯录授权范围、读取下级部门、部门直属成员、用户基本信息的权限，并配置应用通讯录范围。按邮箱定位时，按「通过手机号或邮箱获取用户 ID」接口开通查询权限及邮箱字段权限 |
| 文档和 Wiki | 文档只读 `docx:document:readonly`，解析 Wiki 节点时加开知识库只读 `wiki:wiki:readonly`。创建、追加或更新文档时使用 `docx:document` 或对应的细粒度权限 |
| 云盘文件 | 按需开通列出文件夹内容、下载文件、上传文件权限 |
| 多维表格 | 使用 `bitable:app:readonly` 读取数据表、字段、视图和记录。新增或修改记录时，开通对应的细粒度权限或 `bitable:app` |
| 电子表格 | 使用 `sheets:spreadsheet:readonly` 查询工作表和读取单元格。写入时使用 `sheets:spreadsheet` 或对应的细粒度编辑权限 |

文档、Wiki、云盘和表格还需要给应用授予目标资源的访问权限，写入操作需要编辑权限。细粒度权限可在对应接口的权限要求中核对。 [飞书应用权限说明](https://www.feishu.cn/content/article/7615520954977881029) · [飞书权限列表](https://feishu.apifox.cn/doc-1939254)

### 企业微信

在企业微信管理端创建**智能机器人**，启用 API 模式并选择长连接。将 Bot ID 和 Secret 填入 LarkMesh 后台并开启企微渠道。

| 当前功能 | 开通项目 |
| --- | --- |
| 基础对话、流式回复、主动消息和定时结果 | 使用智能机器人长连接凭证，配置机器人使用范围。群聊中将机器人加入目标群 |
| 图片、文件和语音转写 | 通过智能机器人接收附件及平台提供的语音转写。回传文件或图片使用同一连接的素材上传和媒体回复能力 |
| 会话内单选 | 使用同一长连接发送模板卡片并接收按钮事件 |

这些功能使用智能机器人自身的凭证。当前企微接入无需申请企业自建应用的通讯录、文档或表格权限。 [企业微信官方智能机器人 SDK](https://github.com/WecomTeam/aibot-node-sdk)

### 钉钉

创建**企业内部应用**，添加机器人并启用 Stream 模式，发布版本和设置使用范围。将应用的 Client ID 和 Client Secret 填入 LarkMesh 后台。群聊还需将机器人加入群并 @；私聊需启用机器人单聊能力。 [企业内部应用机器人的配置](https://dingtalk.apifox.cn/doc-3549997)

| 当前功能 | 开通项目 |
| --- | --- |
| 基础对话、主动消息和定时结果 | 企业内机器人发送消息权限 `qyapi_robot_sendmsg`，供群聊发送和单聊批量发送接口使用 |
| 读取聊天附件、回传图片或文件 | 下载使用企业内机器人发送消息权限 `qyapi_robot_sendmsg`。回传还需核对「上传媒体文件」接口在当前应用下的授权状态 |
| AI 卡片进度与会话内单选 | 在权限管理中按「AI 卡片创建并投放」「AI 卡片更新」核对 A2UI 接口权限。通过 Stream 接收卡片回调，并在后台勾选「启用 AI 卡片」选项 |
| 通讯录部门、成员与员工详情 | 通讯录部门信息读权限 `qyapi_get_department_list`、通讯录部门成员读权限 `qyapi_get_department_member`，并将目标部门纳入应用通讯录授权范围。可按部门列成员或按员工 User ID 查询 |
| 普通文档正文 | 企业存储文件读权限 `Storage.File.Read`。提问者需有文档查看权限，回调缺少 Union ID 时还需允许查询员工详情 |
| 普通在线表格 | 在线表格读取权限 `Document.Workbook.Read`，以及查询操作员工详情所需的通讯录读取权限 |
| AI 表格 | AI 表格应用读权限 `Notable.Base.Read.All`，并核对数据表、字段和记录读取接口的权限要求。同样需要查询操作员工详情所需的通讯录读取权限 |

表格查询使用提问者的 Union ID，定时任务使用创建者的 Union ID。对应员工也必须拥有目标表格的读取权限。通讯录报错时，先核对接口权限和数据范围，再用一个已授权的部门验证。 [钉钉机器人接口](https://dingtalk.apifox.cn/doc-3549982) · [机器人附件下载权限](https://dingtalk.apifox.cn/api-140599627) · [通讯录权限说明](https://dingtalk.apifox.cn/doc-392380) · [AI 卡片说明](https://open.dingtalk.com/document/development/ai-card-template)

钉钉使用 `dingtalk-stream` 接收事件，通过 `@alicloud/dingtalk` 调用新版 OpenAPI。旧版通讯录和媒体上传共用 SDK 获取的应用令牌。机器人没有启用群历史查询，群里提问时建议引用原文件并 @ 机器人。若引用未带下载凭证，可单聊发送原件。

## 聊天附件和回复进度

飞书、企微和钉钉将直发和引用文件下载到工作区下的 `attachments/<会话标识>/batch-*`，交给 Pi 按路径读取，保留文件供后续追问。附件格式由 Agent 工具决定，下载大小仍受渠道限制。图片使用 Pi 内置 read，PDF 使用 read_pdf 将原件发送至支持文件输入的模型接口。在线文档链接使用渠道工具。

企微使用平台提供的语音转写。飞书语音需要在后台配置语音转写，填写 OpenAI 兼容的完整语音转写地址。音频会发送到配置的服务，请同时核对认证与转写模型。

Agent 可使用 `send_attachment` 将工作区生成的文件或图片发回当前会话。飞书通过更新同一张卡片展示回答和工具进度，企微通过已有的回复流显示阶段性回答。

## 聊天内单选

当存在多个候选项时，Agent 可以调用 `request_selection`，在飞书或企微智能机器人会话发送 2 至 6 个按钮，并在当前回合等待发起人点击。选择最多等待 60 秒，企微整轮剩余时间较短时会提前结束。请求保存在进程内，服务重启后旧卡片失效。

飞书应用需要在开发者后台启用通过长连接接收「卡片回传交互」回调（`card.action.trigger`）。企微智能机器人通过现有长连接接收模板卡片事件。定时任务不会调用该工具。

## 接入钉钉

在钉钉开放平台创建企业内部应用，为应用添加机器人并启用 Stream 模式，然后发布到测试组织。在后台配置 Client ID 和 Client Secret 并启用钉钉渠道。机器人编码与 Client ID 不同时，还需填写 Robot Code。已有数据库可继续使用，钉钉任务写入现有的渠道化交付记录。

- 私聊需要启用机器人单聊能力，群聊需要把机器人加入群并 @。消息和定时结果通过群聊或单聊主动发送接口交付，发起人必须有组织内员工 ID。钉钉的投递回执表示平台已受理。
- 聊天文件通过机器人消息附件接口下载。回传文件和图片需要媒体上传与机器人发消息权限，可在聊天中让 Agent 调用 `send_attachment`。
- 申请 AI 卡片创建和更新权限后，可在后台勾选「启用 AI 卡片」选项，启用 A2UI 卡片逐段更新和 `request_selection` 按钮回调。需要确保应用以 Stream 接收卡片回调。关闭时使用普通文本回复。

在钉钉私聊或群里回复一条消息，可以让 Agent 利用原消息中的文字、图片和附件。仅处理钉钉随当前消息下发的引用内容。附件过期时，会告知 Agent 该附件无法读取。

钉钉业务工具

| Tool | 能力 |
| --- | --- |
| `dingtalk_im` | 向当前会话发消息，定时执行时关闭 |
| `dingtalk_content` | 以发起人身份按 docKey 和可选索引范围读取文档正文块 |
| `dingtalk_sheets` | 通过工作簿 ID 列出工作表，按 A1 范围读取普通在线表格 |
| `dingtalk_ai_table` | 通过 Base ID 列出数据表、字段、单条记录或分页记录 |
| `dingtalk_directory` | 在应用的通讯录可见范围内读取子部门、部门详情、直属成员和员工基本信息 |

开通方式见[钉钉权限清单](#钉钉)。通讯录工具仅返回员工 ID、姓名、职位和部门列表。

## 通用 Tool，专属 Skill

基础功能由 Tool 提供，公司知识和内部平台流程通过 Skill 配置。

- **Tool**：飞书消息与资源、历史、记忆、任务，提供明确参数、权限和执行回执。
- **Skill**：内部日志、工单、接口及排障方法，说明何时调用、如何查询和理解结果；依赖已配置的工具、脚本或 CLI。
- **任务指令**：时间、筛选条件、接收目标和报告要求，通过对话保存，无需专用 Cron 或公司业务分支。

在后台「服务配置」中启用固定 Workspace，填写工作目录 `/workspace`，并将 Workspace Skill 目录设为 `/workspace/skills`。

例如把专属 Skill 放在 `/workspace/skills/log-query/SKILL.md`，配置后重启。迁移到其他公司时替换 Workspace、Skill、CLI 和认证，保留通用核心。飞书操作始终使用机器人 Tool，不切换个人 CLI 身份。

## 数据与安全边界

PGlite 或 PostgreSQL 保存会话绑定、群模式、事件幂等、任务和执行记录；持久卷保存 Markdown 记忆、Pi JSONL 和工作区。备份与迁移需要保留两部分。

默认工作区为用户主目录下的 `~/.larkmesh/workspace`。受限模式下 Bash 需要系统沙箱，完全访问模式下可修改进程可访问的文件。详见[目录授权](docs/configuration.md#工作区与授权)。 可在管理后台配置渠道白名单；部署仍应限制机器人可用范围、系统权限、文件挂载、网络和资源权限。共享记忆对各会话共享。

目前面向单实例；尚无多实例选主、长任务续租或通用群事件自动化规则。完整限制见 [能力文档](docs/capabilities.md) 和 [安全政策](SECURITY.md)。

## 文档与贡献

| 文档 | 内容 |
|---|---|
| [配置](docs/configuration.md) | TLS、模型、飞书授权和 Skill |
| [部署](docs/deployment.md) | Node.js / Docker、持久化、验收和升级 |
| [架构](docs/architecture.md) | 模块职责、依赖和状态边界 |
| [贡献指南](CONTRIBUTING.md) | 开发规范、中文注释和验证要求 |
| [数据库迁移](packages/database/migrations/README.md) | 初始化与升级 |
| [更新日志](CHANGELOG.md) | 版本变化 |

```bash
corepack yarn run check
```

本地默认使用临时目录运行 PGlite 集成测试，CI 还执行 PostgreSQL 集成测试。如需运行，为专用测试库设置 `TEST_DATABASE_URL`，不要指向业务库。

欢迎通过 [Issues](https://github.com/pojo1234/LarkMesh/issues) 反馈或提交 PR。安全问题请按 [安全政策](SECURITY.md) 私密报告。采用 [MIT License](LICENSE)。

## 管理后台

新库初始化或旧库[升级](packages/database/migrations/README.md)后，在运行服务的电脑上打开 `http://127.0.0.1:8080/admin`，无需登录。管理后台只接受本机直连请求，请勿通过反向代理对外开放。

- **渠道状态**管理机器人凭据、飞书图片大小上限、钉钉卡片和渠道开关。配置写入当前数据库，已启用的渠道会在凭据或选项改变时重连。关闭渠道会停止接收新消息和领取该渠道的到期任务，并取消等待中的单选。
- **[对话调试](http://127.0.0.1:8080/admin#chat)** 使用运行中的模型与助手提示词，无需开启 IM。可选 Skill 或使用 `/skill:名称 问题`，支持流式回答、停止生成、切换和删除对话。调试详情展示耗时、Token 和工具调用。仅开放共享记忆搜索与定时计划预览，不提供 Shell、任意文件读取、IM 投递或任务写入。依赖这些工具的 Skill 只能测试提示词部分。
  - 每轮可添加一个 PNG、JPEG、PDF（最多 5 MB，需要视觉能力和模型支持）或 UTF-8 文本（最多 64 KB）。附件仅本轮发送。消息、相关历史和工具结果会提交给当前模型服务。
  - 文本记录与执行摘要放在当前浏览器标签页的 sessionStorage，最多回传最近 10 轮成功问答。新建对话可重置上下文，旧记录仍能从历史中打开。离开页面会中断生成。
- **访问权限**只保留按渠道配置的用户和会话白名单。Tools 仍按渠道提供，受平台应用和用户权限限制。
- **定时任务**支持暂停、恢复、立即安排执行、查看指令与运行历史。可通过运行记录页筛选会话、Tool、定时任务和管理操作。工具和会话记录只记元数据，不保存消息正文或工具参数。
- **服务配置**支持编辑助手名称、提示词、模型、语音转写、Skill 和 Workspace。配置保存在当前数据库，提示词从下一轮生效，其他服务配置在重启后生效。模型测试会发送一次短请求，不写入配置。模型和转写密钥不回显，留空保留当前值。Skill 页面回显目录并列出当前识别的 Skill；Workspace 展示当前工作目录，支持审批和撤销外部目录访问。

详细迁移说明见 [数据库迁移](packages/database/migrations/README.md)。
