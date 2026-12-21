USE user_db;

ALTER TABLE notification MODIFY COLUMN created_at DATETIME(3) NOT NULL COMMENT '业务发生时间';

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE()
     AND table_name = 'notification' AND index_name = 'idx_user_created_id') = 0,
    'ALTER TABLE notification ADD KEY idx_user_created_id (user_id, created_at, id)',
    'SELECT ''idx_user_created_id already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;
