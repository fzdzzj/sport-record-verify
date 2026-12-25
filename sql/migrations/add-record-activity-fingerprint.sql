-- ============================================================
-- 迁移：sport_record 补 activity_fingerprint（活动身份指纹）+ 用户内唯一键
--
-- 新装：sql/02-record-db.sql 的 sport_record DDL 已含列与唯一键，本迁移幂等跳过；
-- 存量：按 information_schema 条件 ALTER，可重复执行。
-- 旧记录该列为 NULL；MySQL 唯一索引允许多个 NULL，因此历史重复活动可并存，
-- 新提交由服务端 ActivityFingerprint 定位已有记录（3004）。
-- ============================================================

USE record_db;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'sport_record' AND column_name = 'activity_fingerprint') = 0,
    'ALTER TABLE `sport_record` ADD COLUMN `activity_fingerprint` CHAR(64) DEFAULT NULL COMMENT ''活动身份指纹（用户内唯一；旧记录为空）'' AFTER `request_fingerprint`',
    'SELECT ''activity_fingerprint already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = 'sport_record' AND index_name = 'uk_user_activity_fingerprint') = 0,
    'ALTER TABLE `sport_record` ADD UNIQUE KEY `uk_user_activity_fingerprint` (`user_id`, `activity_fingerprint`)',
    'SELECT ''uk_user_activity_fingerprint already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;
