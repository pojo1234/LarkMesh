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

## 快速开始

需要 **Node.js 22.12+、Yarn 1.x 和 PostgreSQL 16+**。以下使用 Docker Compose 启动本地数据库；已有数据库可跳过 Compose 并修改连接配置。

```bash
git clone https://github.com/pojo1234/LarkMesh.git
cd LarkMesh
cp .env.example .env
corepack yarn install --frozen-lockfile
docker compose up -d --wait db
corepack yarn db:init
corepack yarn start
```

默认示例关闭飞书、模型和调度。访问 `http://localhost:8080/health` 应返回 `{"status":"ok"}`。`db:init` 自动读取项目 .env，仅用于空 schema 的首次初始化，拒绝重复执行。

### 接上模型和飞书

在 .env 中配置并重启：

```dotenv
PI_ENABLED=true
PI_MODEL_ID=<模型 ID>
PI_MODEL_BASE_URL=<模型 API 地址>
PI_MODEL_API=openai-responses
PI_MODEL_API_KEY=<模型密钥>

FEISHU_ENABLED=true
FEISHU_APP_ID=<应用 ID>
FEISHU_APP_SECRET=<应用 Secret>
```

飞书使用长连接，订阅 `im.message.receive_v1` 和 `im.chat.member.bot.added_v1`；按需开通消息、历史、表情、通讯录和资源权限，无需公网事件回调。群内仍须 @机器人，图片分析还需视觉模型和 `PI_MODEL_VISION=true`。

启用模型和飞书时会同时启动调度，已有到期任务也会被执行。首次联调应使用独立测试数据库，启动前核对已有任务；当前开源版没有独立调度开关。

## 聊天附件和回复进度

飞书和企微智能机器人可处理单条消息中的多张图片，以及 TXT、日志、CSV、TSV、Markdown、JSON 和带文本层的 PDF。分析图片需要启用视觉模型。Docker 镜像已包含 PDF 提取工具，直接运行 Node.js 时需要自行安装 Poppler 的 `pdftotext`。扫描件不包含 OCR。

企微使用平台提供的语音转写。飞书语音需要设置 `LARKMESH_TRANSCRIPTION_URL`，填写 OpenAI 兼容的完整语音转写地址。音频会发送到配置的服务，认证与模型配置见 `.env.example`。

Agent 可使用 `send_attachment` 将工作区生成的文件或图片发回当前会话。飞书通过更新同一张卡片展示回答和工具进度，企微通过已有的回复流显示阶段性回答。

## 聊天内单选

当存在多个候选项时，Agent 可以调用 `request_selection`，在飞书或企微智能机器人会话发送 2 至 6 个按钮，并在当前回合等待发起人点击。选择最多等待 60 秒，企微整轮剩余时间较短时会提前结束。请求保存在进程内，服务重启后旧卡片失效。

飞书应用需要在开发者后台启用通过长连接接收「卡片回传交互」回调（`card.action.trigger`）。企微智能机器人通过现有长连接接收模板卡片事件。定时任务不会调用该工具。

## 接入钉钉

在钉钉开放平台创建企业内部应用，为应用添加机器人并启用 Stream 模式，然后发布到测试组织。在运行环境配置 `DINGTALK_ENABLED=true`、`DINGTALK_CLIENT_ID` 和 `DINGTALK_CLIENT_SECRET`。机器人编码与 Client ID 不同时，还需配置 `DINGTALK_ROBOT_CODE`。已有数据库可继续使用，钉钉任务写入现有的渠道化交付记录。

- 私聊需要启用机器人单聊能力，群聊需要把机器人加入群并 @。消息和定时结果通过群聊或单聊主动发送接口交付，发起人必须有组织内员工 ID。钉钉的投递回执表示平台已受理。
- 聊天文件通过机器人消息附件接口下载。回传文件和图片需要媒体上传与机器人发消息权限，可在聊天中让 Agent 调用 `send_attachment`。
- 申请 AI 卡片创建和更新权限后，可设置 `DINGTALK_CARDS_ENABLED=true`，启用 A2UI 卡片逐段更新和 `request_selection` 按钮回调。需要确保应用以 Stream 接收卡片回调。关闭时使用普通文本回复。

在钉钉私聊或群里回复一条消息，可以让 Agent 利用原消息中的文字、图片和附件。仅处理钉钉随当前消息下发的引用内容。附件过期时，会告知 Agent 该附件无法读取。

钉钉只读业务工具：

| Tool | 查询内容 |
| --- | --- |
| `dingtalk_sheets` | 通过工作簿 ID 列出工作表，按 A1 范围读取普通在线表格 |
| `dingtalk_ai_table` | 通过 Base ID 列出数据表、字段、单条记录或分页记录 |
| `dingtalk_directory` | 在应用的通讯录可见范围内读取子部门、部门详情、直属成员和员工基本信息 |

在钉钉开放平台为应用开通相应的表格和通讯录读取权限，并配置应用的通讯录可见范围。普通在线表格使用 `Document.Workbook.Read` 权限；AI 表格使用对应数据表、字段及记录读取权限。表格接口使用本次提问者（定时任务使用创建者）的员工 ID 查询 Union ID 后访问，且该员工需有表格访问权限。通讯录工具仅返回员工 ID、姓名、职位和部门列表，不返回手机号或邮箱。

## 通用 Tool，专属 Skill

基础功能由 Tool 提供，公司知识和内部平台流程通过 Skill 配置。

- **Tool**：飞书消息与资源、历史、记忆、任务，提供明确参数、权限和执行回执。
- **Skill**：内部日志、工单、接口及排障方法，说明何时调用、如何查询和理解结果；依赖已配置的工具、脚本或 CLI。
- **任务指令**：时间、筛选条件、接收目标和报告要求，通过对话保存，无需专用 Cron 或公司业务分支。

```dotenv
LARKMESH_WORKSPACE_DIR=/workspace
LARKMESH_WORKSPACE_SKILLS_DIR=/workspace/skills
```

例如把专属 Skill 放在 `/workspace/skills/log-query/SKILL.md`，配置后重启。迁移到其他公司时替换 Workspace、Skill、CLI 和认证，保留通用核心。飞书操作始终使用机器人 Tool，不切换个人 CLI 身份。

## 数据与安全边界

PostgreSQL 保存会话绑定、群模式、事件幂等、任务和执行记录；持久卷保存 Markdown 记忆、Pi JSONL 和工作区。备份与迁移需要保留两部分。

**Bash 没有内置文件系统沙箱，可以修改或删除进程可访问的文件。** 当前开源版没有应用内用户/群白名单；部署必须限制机器人可用范围、系统权限、文件挂载、网络和资源权限。共享记忆对各会话共享。

目前面向单实例；尚无多实例选主、长任务续租或通用群事件自动化规则。完整限制见 [能力文档](docs/capabilities.md) 和 [安全政策](SECURITY.md)。

## 文档与贡献

| 文档 | 内容 |
|---|---|
| [配置](docs/configuration.md) | TLS、模型、飞书授权和 Skill |
| [部署](docs/deployment.md) | Node.js / Docker、持久化、验收和升级 |
| [架构](docs/architecture.md) | 模块职责、依赖和状态边界 |
| [贡献指南](CONTRIBUTING.md) | 开发规范、中文注释和验证要求 |
| [数据库迁移](db/migrations/README.md) | 初始化与升级 |
| [更新日志](CHANGELOG.md) | 版本变化 |

```bash
corepack yarn run check
```

CI 执行真实 PostgreSQL 集成测试；本地默认不连接数据库。如需运行，为专用测试库设置 `TEST_DATABASE_URL`，不要指向业务库。

欢迎通过 [Issues](https://github.com/pojo1234/LarkMesh/issues) 反馈或提交 PR。安全问题请按 [安全政策](SECURITY.md) 私密报告。采用 [MIT License](LICENSE)。
