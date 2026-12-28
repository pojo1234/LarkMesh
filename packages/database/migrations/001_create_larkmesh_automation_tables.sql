BEGIN;

CREATE SCHEMA larkmesh;

COMMENT ON SCHEMA larkmesh IS 'LarkMesh 的结构化运行状态；Markdown 记忆、Pi Session、文件和工作区继续使用持久化数据卷。';

CREATE TABLE larkmesh.automation_job (
    id              UUID PRIMARY KEY,
    name            VARCHAR(80) NOT NULL,
    trigger         JSONB NOT NULL,
    instruction     TEXT NOT NULL,
    execution_policy JSONB NOT NULL DEFAULT '{"sessionMode":"isolated"}'::JSONB,
    delivery        JSONB NOT NULL DEFAULT '{"mode":"none"}'::JSONB,
    owner           JSONB NOT NULL,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    next_run_at     TIMESTAMPTZ,
    runtime_state   JSONB NOT NULL DEFAULT '{}'::JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at      TIMESTAMPTZ,
    CONSTRAINT ck_automation_job_name_nonempty CHECK (BTRIM(name) <> ''),
    CONSTRAINT ck_automation_job_instruction_nonempty CHECK (BTRIM(instruction) <> ''),
    CONSTRAINT ck_automation_job_trigger_object CHECK (JSONB_TYPEOF(trigger) = 'object'),
    CONSTRAINT ck_automation_job_trigger_kind
        CHECK (trigger ->> 'kind' IN ('at', 'every', 'cron')),
    CONSTRAINT ck_automation_job_execution_policy_object CHECK (JSONB_TYPEOF(execution_policy) = 'object'),
    CONSTRAINT ck_automation_job_delivery_object CHECK (JSONB_TYPEOF(delivery) = 'object'),
    CONSTRAINT ck_automation_job_owner_object CHECK (JSONB_TYPEOF(owner) = 'object'),
    CONSTRAINT ck_automation_job_runtime_state_object CHECK (JSONB_TYPEOF(runtime_state) = 'object'),
    CONSTRAINT ck_automation_job_enabled_has_next_run CHECK (enabled = FALSE OR next_run_at IS NOT NULL),
    CONSTRAINT ck_automation_job_deleted_disabled CHECK (deleted_at IS NULL OR enabled = FALSE)
);

COMMENT ON TABLE larkmesh.automation_job IS '自动任务定义与当前调度状态；Agent 根据任务描述和受控执行策略自主调用工具完成目标。';
COMMENT ON COLUMN larkmesh.automation_job.id IS '自动任务唯一标识，由应用生成 UUID。';
COMMENT ON COLUMN larkmesh.automation_job.name IS '用户可识别的任务名称，最长 80 个字符。';
COMMENT ON COLUMN larkmesh.automation_job.trigger IS '触发规则；kind 当前支持 at、every、cron，并包含时间、间隔或 Cron 表达式等参数。';
COMMENT ON COLUMN larkmesh.automation_job.instruction IS '交给默认 Agent 执行的自然语言任务描述；Agent 可在授权范围内自主编排 Skill 和 Tool。';
COMMENT ON COLUMN larkmesh.automation_job.execution_policy IS '受控执行策略，例如 Session 模式、工具白名单和超时时间；不得保存密钥。';
COMMENT ON COLUMN larkmesh.automation_job.delivery IS '执行完成后的交付策略；mode 可为 none、feishu 或 webhook，并包含目标配置。';
COMMENT ON COLUMN larkmesh.automation_job.owner IS '任务所有者及来源上下文，例如平台、用户 ID、飞书会话 scope 和创建消息 ID。';
COMMENT ON COLUMN larkmesh.automation_job.enabled IS '任务是否允许被调度；暂停、一次性任务完成或软删除后为 false。';
COMMENT ON COLUMN larkmesh.automation_job.next_run_at IS '下一次计划执行时间；禁用或已完成的一次性任务可以为空。';
COMMENT ON COLUMN larkmesh.automation_job.runtime_state IS '调度器内部状态，例如连续失败次数或延期原因；业务结果不得写入此字段。';
COMMENT ON COLUMN larkmesh.automation_job.created_at IS '任务创建时间。';
COMMENT ON COLUMN larkmesh.automation_job.updated_at IS '任务定义或调度状态最后更新时间。';
COMMENT ON COLUMN larkmesh.automation_job.deleted_at IS '任务软删除时间；保留历史运行记录。';

CREATE INDEX idx_automation_job_due
    ON larkmesh.automation_job (next_run_at, id)
    WHERE enabled = TRUE AND deleted_at IS NULL;

COMMENT ON INDEX larkmesh.idx_automation_job_due IS '调度器按时间领取已启用且未删除的到期任务。';

CREATE INDEX idx_automation_job_owner
    ON larkmesh.automation_job USING GIN (owner JSONB_PATH_OPS)
    WHERE deleted_at IS NULL;

COMMENT ON INDEX larkmesh.idx_automation_job_owner IS '按任务所有者或来源飞书会话查询可管理任务。';

CREATE TABLE larkmesh.automation_run (
    id                   UUID PRIMARY KEY,
    job_id               UUID NOT NULL,
    idempotency_key      VARCHAR(300) NOT NULL UNIQUE,
    scheduled_at         TIMESTAMPTZ NOT NULL,
    execution_status     VARCHAR(16) NOT NULL,
    execution_session_id VARCHAR(200),
    started_at           TIMESTAMPTZ NOT NULL,
    completed_at         TIMESTAMPTZ,
    result_summary       TEXT,
    result_data          JSONB NOT NULL DEFAULT '{}'::JSONB,
    artifacts            JSONB NOT NULL DEFAULT '[]'::JSONB,
    delivery             JSONB NOT NULL DEFAULT '{"status":"not_requested"}'::JSONB,
    error_message        TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_automation_run_job
        FOREIGN KEY (job_id) REFERENCES larkmesh.automation_job (id) ON DELETE RESTRICT,
    CONSTRAINT ck_automation_run_status
        CHECK (execution_status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'skipped')),
    CONSTRAINT ck_automation_run_terminal_time
        CHECK (execution_status IN ('queued', 'running') OR completed_at IS NOT NULL),
    CONSTRAINT ck_automation_run_result_data_object CHECK (JSONB_TYPEOF(result_data) = 'object'),
    CONSTRAINT ck_automation_run_artifacts_array CHECK (JSONB_TYPEOF(artifacts) = 'array'),
    CONSTRAINT ck_automation_run_delivery_object CHECK (JSONB_TYPEOF(delivery) = 'object'),
    CONSTRAINT ck_automation_run_failed_error
        CHECK (execution_status <> 'failed' OR error_message IS NOT NULL)
);

COMMENT ON TABLE larkmesh.automation_run IS '自动任务的单次运行记录，同时保存执行结果、产物引用和实际交付状态。';
COMMENT ON COLUMN larkmesh.automation_run.id IS '单次运行唯一标识，由应用生成 UUID。';
COMMENT ON COLUMN larkmesh.automation_run.job_id IS '所属自动任务 ID。';
COMMENT ON COLUMN larkmesh.automation_run.idempotency_key IS '本次运行幂等键；计划执行通常由任务 ID 与计划时间组合生成。';
COMMENT ON COLUMN larkmesh.automation_run.scheduled_at IS '本次运行原定触发时间；立即执行也需记录请求时间。';
COMMENT ON COLUMN larkmesh.automation_run.execution_status IS '执行状态：queued、running、completed、failed、cancelled 或 skipped。';
COMMENT ON COLUMN larkmesh.automation_run.execution_session_id IS '本次执行使用的 Agent Session 标识；独立执行时与聊天 Session 分离。';
COMMENT ON COLUMN larkmesh.automation_run.started_at IS '任务开始执行时间。';
COMMENT ON COLUMN larkmesh.automation_run.completed_at IS '任务进入终态的时间。';
COMMENT ON COLUMN larkmesh.automation_run.result_summary IS '供人员阅读和消息推送使用的结果摘要。';
COMMENT ON COLUMN larkmesh.automation_run.result_data IS '结构化执行结果；只保存可查询的小型数据，不保存文件二进制。';
COMMENT ON COLUMN larkmesh.automation_run.artifacts IS '产物引用数组，例如本地文件、飞书文档、表格、多维表格或外部数据记录的 URI 与元数据。';
COMMENT ON COLUMN larkmesh.automation_run.delivery IS '本次运行的实际交付结果，包括目标、状态、外部消息 ID、时间和脱敏错误；执行与交付状态相互独立。';
COMMENT ON COLUMN larkmesh.automation_run.error_message IS '执行失败的脱敏错误摘要，不得保存密钥、令牌或完整请求头。';
COMMENT ON COLUMN larkmesh.automation_run.created_at IS '运行记录创建时间。';

CREATE INDEX idx_automation_run_job_time
    ON larkmesh.automation_run (job_id, scheduled_at DESC);

COMMENT ON INDEX larkmesh.idx_automation_run_job_time IS '按任务倒序查询运行历史。';

CREATE INDEX idx_automation_run_active
    ON larkmesh.automation_run (started_at)
    WHERE execution_status IN ('queued', 'running');

COMMENT ON INDEX larkmesh.idx_automation_run_active IS '查找排队或长时间未完成的运行记录。';

CREATE INDEX idx_automation_run_delivery
    ON larkmesh.automation_run USING GIN (delivery JSONB_PATH_OPS);

COMMENT ON INDEX larkmesh.idx_automation_run_delivery IS '按飞书 message_id 或其他外部交付标识反查任务运行，支持用户引用结果继续对话。';

COMMIT;
