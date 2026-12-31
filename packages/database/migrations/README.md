# 数据库迁移

DoFinch · 松雀沿用 `larkmesh` schema、原 SQL 文件名和迁移记录。仅切换品牌无需执行初始化或迁移命令。路径兼容规则见[配置文档](../../../docs/configuration.md#从-larkmesh-升级)。

## PGlite

首次启动或运行 `yarn db:init` 时，系统在一个事务内应用脚本并记录到 `larkmesh.schema_migration`。后续启动只执行新增脚本，迁移记录与脚本顺序不符时拒绝启动。已发布的脚本不要重命名或改写。升级前停服备份整个应用数据目录和工作区，旧版程序回滚时配套恢复。禁止对 PGlite 使用旧版 PostgreSQL 的 005 配置导入命令。

## PostgreSQL

准备 PostgreSQL 16+，在项目根目录配置 .env 中的 DATABASE_URL 与 DATABASE_SSL_MODE，然后首次执行：

```bash
corepack yarn db:init
```

命令自动读取 .env，按文件名升序在同一事务中初始化。事务锁防止并发创建；已有 larkmesh schema 时拒绝执行，不清理数据。不要将真实连接串写进日志或 Issue。

已有部署先备份并核对已应用脚本，只执行新增迁移。PostgreSQL 当前没有迁移版本表；后续 schema 变更必须提供版本追踪、兼容及回滚说明，不能对已有 schema 重复运行 db:init。

初始 SQL 自带事务边界，供手动执行使用；初始化命令将其合并到一个事务。手动使用 psql 时，Shell 不自动读取 .env，应另外配置连接环境。

## 从 004 升级至 005

先备份数据库、旧版程序、环境变量和数据目录，停止旧实例。若尚未安装 004，先应用 `004_create_admin_console.sql`。在原部署目录、原运行环境下执行以下命令。保留原 `.env` 和原数据路径（`DOFINCH_DATA_DIR`，兼容 `LARKMESH_DATA_DIR`），以便读取原凭据和工作区路径。

```bash
# 只读预览，核对配置来源、渠道开关和访问模式
corepack yarn db:migrate-config
# 确认目标数据库、密钥存储和渠道状态后提交
corepack yarn db:migrate-config --apply
```

升级脚本在同一事务中执行 005 并导入配置。不要提前手动执行 005，已有两张新表时脚本会跳过，只有一张时会中止。首次安装用 `db:init`，不导入历史配置。

- 服务按分组优先读取 `service-settings.json`，机器人凭据按渠道优先读取 `channel-credentials.json`，缺失时使用旧环境配置。
- 渠道开关优先使用 `admin_policy`，未指定时沿用环境变量。缺少凭据的渠道保持关闭。访问策略沿用旧表。
- 模型和机器人密钥会以明文存入目标数据库，后台不回显。限制数据库、备份和旧文件访问权限。
- 升级保留旧表、旧文件和其他业务数据。新版本只读写两张新配置表。核对 5 个服务分组、3 个渠道和白名单，检查到期任务后再启动新版。验证成功后将运行环境精简到 [.env.example](../../../.env.example) 中的部署变量。
- 回滚时停止新版，恢复旧代码、环境和原数据目录，再启动旧版。旧版沿用原策略表，升级后在新后台做的修改不会自动同步回旧配置。保留两张新表避免丢失新配置。
