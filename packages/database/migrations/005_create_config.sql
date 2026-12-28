BEGIN;

CREATE TABLE larkmesh.service_config (
    section VARCHAR(64) PRIMARY KEY,
    config JSONB NOT NULL CHECK (jsonb_typeof(config) = 'object'),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE larkmesh.channel_config (
    channel VARCHAR(32) PRIMARY KEY,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    credentials JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(credentials) = 'object'),
    options JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(options) = 'object'),
    access_policy JSONB NOT NULL DEFAULT '{"mode":"open","users":[],"chats":[]}' CHECK (jsonb_typeof(access_policy) = 'object'),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO larkmesh.service_config(section, config) VALUES
    ('assistant', '{"name":"LarkMesh","instructions":""}'),
    ('model', '{"enabled":false,"provider":"aigateway","api":"openai-responses","thinkingLevel":"medium","vision":false}'),
    ('transcription', '{"model":"whisper-1"}'),
    ('skills', '{"directory":"skills"}'),
    ('workspace', '{}');

INSERT INTO larkmesh.channel_config(channel, options) VALUES
    ('feishu', '{"maxImageBytes":8000000}'),
    ('wecom', '{}'),
    ('dingtalk', '{"cardsEnabled":false}');

COMMIT;
