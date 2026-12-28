BEGIN;

UPDATE larkmesh.automation_job
SET delivery = jsonb_set(delivery, '{channel}', '"feishu"'::jsonb, true)
WHERE delivery ->> 'channel' IS NULL;

UPDATE larkmesh.automation_run
SET delivery = CASE
    WHEN delivery -> 'messages' IS NULL THEN delivery
    ELSE jsonb_set(
        delivery,
        '{messages}',
        (
            SELECT COALESCE(jsonb_agg(
                CASE
                    WHEN message ->> 'channel' IS NULL
                        THEN message || '{"channel":"feishu"}'::jsonb
                    ELSE message
                END
            ), '[]'::jsonb)
            FROM jsonb_array_elements(delivery -> 'messages') AS message
        ),
        true
    )
END;

COMMENT ON COLUMN larkmesh.automation_job.delivery IS '执行完成后的交付渠道与目标；channel 可为 feishu 或 wecom。';
COMMENT ON COLUMN larkmesh.automation_run.delivery IS '本次运行的渠道化交付状态，包含渠道、消息 ID、时间和脱敏错误。';

COMMIT;
