BEGIN;

CREATE TABLE larkmesh.conversation_binding (
    scope         VARCHAR(512) PRIMARY KEY,
    session_id    VARCHAR(200) NOT NULL,
    session_file  TEXT,
    generation    INTEGER NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT ck_conversation_binding_generation CHECK (generation >= 0)
);

COMMENT ON TABLE larkmesh.conversation_binding IS '飞书逻辑会话与 Agent Session 的绑定；/new 通过递增 generation 切换上下文。';
COMMENT ON COLUMN larkmesh.conversation_binding.scope IS '逻辑会话唯一标识，例如 dm:<chat_id>、group:<chat_id> 或 topic:<chat_id>:<thread_id>。';
COMMENT ON COLUMN larkmesh.conversation_binding.session_id IS 'Agent Runtime 返回的 Session 标识；首次初始化期间可以为 pending。';
COMMENT ON COLUMN larkmesh.conversation_binding.session_file IS '可选的 Session 持久化文件路径；文件本体仍位于 Runtime 数据卷。';
COMMENT ON COLUMN larkmesh.conversation_binding.generation IS '会话代次；每次执行 /new 后递增。';
COMMENT ON COLUMN larkmesh.conversation_binding.created_at IS '绑定首次创建时间。';
COMMENT ON COLUMN larkmesh.conversation_binding.updated_at IS '绑定最后更新时间。';

CREATE INDEX idx_conversation_binding_session_id
    ON larkmesh.conversation_binding (session_id);

COMMENT ON INDEX larkmesh.idx_conversation_binding_session_id IS '按 Agent Session 标识反查飞书逻辑会话。';

CREATE TABLE larkmesh.feishu_chat (
    chat_id       VARCHAR(128) PRIMARY KEY,
    chat_mode     VARCHAR(16) NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT ck_feishu_chat_mode CHECK (chat_mode IN ('group', 'topic'))
);

COMMENT ON TABLE larkmesh.feishu_chat IS '飞书群聊模式缓存，用于决定普通群按群建会话，话题群按话题建会话。';
COMMENT ON COLUMN larkmesh.feishu_chat.chat_id IS '飞书群聊 chat_id。';
COMMENT ON COLUMN larkmesh.feishu_chat.chat_mode IS '群聊模式：group 表示普通群，topic 表示话题群。';
COMMENT ON COLUMN larkmesh.feishu_chat.created_at IS '群信息首次记录时间。';
COMMENT ON COLUMN larkmesh.feishu_chat.updated_at IS '群信息最后更新时间。';

CREATE TABLE larkmesh.feishu_event_claim (
    claim_key         VARCHAR(255) PRIMARY KEY,
    event_type        VARCHAR(64) NOT NULL,
    process_status    VARCHAR(16) NOT NULL DEFAULT 'processing',
    claimed_at        TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lease_expires_at  TIMESTAMPTZ,
    completed_at      TIMESTAMPTZ,
    error_message     TEXT,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT ck_feishu_event_claim_status
        CHECK (process_status IN ('processing', 'completed', 'failed')),
    CONSTRAINT ck_feishu_event_claim_completed_at
        CHECK (process_status <> 'completed' OR completed_at IS NOT NULL),
    CONSTRAINT ck_feishu_event_claim_failed_error
        CHECK (process_status <> 'failed' OR error_message IS NOT NULL)
);

COMMENT ON TABLE larkmesh.feishu_event_claim IS '飞书事件消费幂等与短期租约记录，避免消息重投造成重复回答或重复欢迎。';
COMMENT ON COLUMN larkmesh.feishu_event_claim.claim_key IS '事件幂等键；消息通常使用 message_id，进群事件使用 bot-added:<event_id>。';
COMMENT ON COLUMN larkmesh.feishu_event_claim.event_type IS '飞书事件类型；当前使用 message 和 bot_added，并允许后续扩展卡片回调等事件。';
COMMENT ON COLUMN larkmesh.feishu_event_claim.process_status IS '处理状态：processing、completed 或 failed。';
COMMENT ON COLUMN larkmesh.feishu_event_claim.claimed_at IS '当前消费者首次领取事件的时间。';
COMMENT ON COLUMN larkmesh.feishu_event_claim.lease_expires_at IS '处理中记录的租约过期时间；实例异常退出后允许重新领取。';
COMMENT ON COLUMN larkmesh.feishu_event_claim.completed_at IS '事件成功处理完成时间。';
COMMENT ON COLUMN larkmesh.feishu_event_claim.error_message IS '最近一次处理失败的脱敏错误摘要，不得保存密钥或完整请求头。';
COMMENT ON COLUMN larkmesh.feishu_event_claim.updated_at IS '事件处理状态最后更新时间。';

CREATE INDEX idx_feishu_event_claim_recovery
    ON larkmesh.feishu_event_claim (lease_expires_at)
    WHERE process_status = 'processing';

COMMENT ON INDEX larkmesh.idx_feishu_event_claim_recovery IS '查找租约已过期、可以重新领取的飞书事件。';

COMMIT;
