# 部署松雀

DoFinch 可使用 Node.js 常驻进程或 Docker，当前按单实例部署。已有实例请先阅读[从 LarkMesh 升级](configuration.md#从-larkmesh-升级)，保留原始数据和启动配置。

## 本地开发

本地试用可不配置数据库，直接按[快速开始](../README.md#快速开始)使用 PGlite。该模式要求单进程和本地持久化文件系统。已有 .env 时请先核对[驱动选择及数据目录](configuration.md#数据目录)。

## PostgreSQL 部署

Compose 仅提供开发数据库，沿用 `larkmesh` 库名、角色和 `postgres-data` 卷，使用公开测试密码且端口只绑定 127.0.0.1，不应原样用于生产。已有环境请保留原 Compose 项目名称，以免分配新的空卷。

`corepack yarn db:init` 读取 .env，以事务执行初始建表。已有 schema 会拒绝执行；升级不可通过删除 schema 重来。

## Node.js 常驻服务

1. 安装 Node.js 22.12+ 与锁文件依赖，配置 PostgreSQL 网络、TLS 与凭据。
2. 初始化空数据库，创建可写的数据目录，确认 Workspace 和 Skill 目录存在。
3. 旧版 PostgreSQL 尚未应用 005 时，先[迁移旧配置](../packages/database/migrations/README.md)，核对渠道开关和到期任务。
4. 用进程管理器注入变量并执行 `node --import tsx apps/server/src/main.ts`；或使用读取项目 .env 的 `corepack yarn start`。
5. 从本机管理后台配置模型、机器人和访问白名单，按提示重启。验证已启用渠道的事件订阅、API 权限和资源共享范围。

生产数据库使用 require 校验证书；私有 CA 可通过 NODE_EXTRA_CA_CERTS 配置信任，不关闭生产校验。详见 [配置](configuration.md)。

## Docker

以下示例用于**首次部署**。升级已有容器时，继续使用原来的卷名、挂载路径和目录配置。镜像仍支持旧版的 `larkmesh-data` 卷挂载到 `/data/larkmesh`。原有会话和文件授权可能引用绝对路径，不要仅为了更名就移动数据。

```bash
docker build -f deploy/Dockerfile -t dofinch:local .
docker volume create dofinch-data
docker run --rm --name dofinch \
  --env-file .env \
  -p 127.0.0.1:8080:8080 \
  --mount source=dofinch-data,target=/data/dofinch \
  -e DOFINCH_DATA_DIR=/data/dofinch \
  -e DOFINCH_DEFAULT_WORKSPACE=/data/dofinch/workspace \
  dofinch:local
```

先配置容器可达的数据库并初始化。容器的 127.0.0.1 指向自身，不能直接沿用开发 .env 的宿主回环地址，应使用数据库服务名或实际可达地址。镜像默认使用 PostgreSQL，启动时不自动迁移。若设置 `DATABASE_DRIVER=pglite`，启动时会在数据卷内自动初始化和升级。

镜像以非 root 用户运行，包含源代码和标准 Skill；公司 CLI 需自行安装、认证及挂载 Workspace。限制可写目录和网络，不将个人 .env 或业务数据复制进镜像。

## 验收与升级

- `/health` 返回 200。`/ready` 只展示启用状态，仍需实际测试模型与渠道。
- 在明确授权的测试私聊、群中验证 @、引用图片、测试文档与真实发送回执，核对机器人可用范围。
- 确认重启后 Session 与记忆保留。
- 启用模型后会启动调度。启动前核对已有任务，所有到期任务都可能执行。
- 对话创建一次性测试任务，核对任务 ID、运行记录和实际推送，完成后清理。

更新前备份数据库与数据卷，记录源码、镜像及配置，确认没有在途任务。关机流程不会等待全部任务，避免中断副作用操作；旧、新实例不要同时消费同一机器人或任务库。

回滚使用上一已验证镜像和兼容配置，核对 schema 兼容性，不删除数据或重跑初始化。数据库中的 Session 路径依赖数据卷，两者必须配套恢复。
