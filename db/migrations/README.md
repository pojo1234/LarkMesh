# 数据库迁移

准备 PostgreSQL 16+，在项目根目录配置 .env 中的 DATABASE_URL 与 DATABASE_SSL_MODE，然后首次执行：

```bash
corepack yarn db:init
```

命令自动读取 .env，按文件名升序在同一事务中初始化。事务锁防止并发创建；已有 larkmesh schema 时拒绝执行，不清理数据。不要将真实连接串写进日志或 Issue。

已有部署先备份并核对已应用脚本，只执行新增迁移。当前没有迁移版本表；后续 schema 变更必须提供版本追踪、兼容及回滚说明，不能对已有 schema 重复运行 db:init。

初始 SQL 自带事务边界，供手动执行使用；初始化命令将其合并到一个事务。手动使用 psql 时，Shell 不自动读取 .env，应另外配置连接环境。

已有部署使用管理后台时只需单独应用 `004_create_admin_console.sql`。该迁移只新增后台配置与运行记录表，可重复应用。
