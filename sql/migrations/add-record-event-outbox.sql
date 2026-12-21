USE record_db;

CREATE TABLE IF NOT EXISTS `record_event_outbox` (
    `event_id`         CHAR(36)    NOT NULL,
    `record_id`        BIGINT      NOT NULL,
    `user_id`          BIGINT      NOT NULL,
    `event_type`       VARCHAR(32) NOT NULL,
    `record_version`   INT         NOT NULL,
    `record_status`    TINYINT     DEFAULT NULL,
    `trace_id`         VARCHAR(128) DEFAULT NULL,
    `delivery_status`  VARCHAR(12) NOT NULL DEFAULT 'PENDING',
    `attempts`         INT         NOT NULL DEFAULT 0,
    `created_at`       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `next_attempt_at`  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `sent_at`          DATETIME(3) DEFAULT NULL,
    PRIMARY KEY (`event_id`),
    UNIQUE KEY `uk_record_event_version` (`record_id`, `event_type`, `record_version`),
    KEY `idx_record_outbox_due` (`delivery_status`, `next_attempt_at`, `event_id`)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COMMENT ='Record transactional outbox';
