BEGIN;

CREATE TABLE IF NOT EXISTS larkmesh.admin_policy (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    settings JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS larkmesh.admin_activity (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    channel VARCHAR(24),
    scope VARCHAR(512),
    reference VARCHAR(512),
    kind VARCHAR(24) NOT NULL,
    operation VARCHAR(100) NOT NULL,
    status VARCHAR(24) NOT NULL,
    duration_ms INTEGER
);

CREATE INDEX IF NOT EXISTS ix_admin_activity_recent ON larkmesh.admin_activity (occurred_at DESC, id DESC);
COMMIT;
