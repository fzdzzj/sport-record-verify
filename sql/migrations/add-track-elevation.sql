-- ============================================================
-- 迁移：轨迹海拔全链路补列 ele（米，DECIMAL(8,2)，0 为合法值，NULL 表示无数据）
-- 覆盖：逻辑表 track_point（若存在）、热分片 track_point_0..15、归档分片 track_point_archive_0..15
--
-- 新装：sql/02、04、05 已含本列，执行本迁移时逐表幂等跳过；
-- 存量：逐表用 information_schema.tables/columns 判断「表存在且列不存在」才 ALTER，
--       表不存在时跳过而不是失败；可重复执行（列已存在即跳过）。
-- 列定义与 sql/04/05 分片 DDL 逐字一致（AFTER lng 保持列序）。
-- ============================================================

USE record_db;

-- track_point
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_0
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_0') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_0' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_0` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_0.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_1
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_1') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_1' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_1` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_1.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_2
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_2') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_2' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_2` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_2.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_3
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_3') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_3' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_3` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_3.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_4
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_4') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_4' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_4` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_4.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_5
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_5') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_5' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_5` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_5.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_6
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_6') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_6' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_6` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_6.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_7
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_7') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_7' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_7` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_7.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_8
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_8') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_8' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_8` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_8.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_9
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_9') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_9' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_9` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_9.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_10
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_10') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_10' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_10` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_10.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_11
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_11') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_11' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_11` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_11.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_12
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_12') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_12' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_12` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_12.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_13
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_13') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_13' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_13` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_13.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_14
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_14') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_14' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_14` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_14.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_15
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_15') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_15' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_15` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_15.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_0
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_0') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_0' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_0` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_0.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_1
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_1') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_1' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_1` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_1.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_2
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_2') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_2' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_2` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_2.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_3
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_3') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_3' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_3` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_3.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_4
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_4') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_4' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_4` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_4.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_5
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_5') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_5' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_5` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_5.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_6
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_6') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_6' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_6` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_6.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_7
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_7') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_7' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_7` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_7.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_8
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_8') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_8' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_8` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_8.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_9
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_9') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_9' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_9` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_9.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_10
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_10') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_10' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_10` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_10.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_11
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_11') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_11' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_11` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_11.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_12
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_12') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_12' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_12` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_12.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_13
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_13') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_13' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_13` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_13.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_14
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_14') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_14' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_14` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_14.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- track_point_archive_15
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_15') = 1
    AND (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'track_point_archive_15' AND column_name = 'ele') = 0,
    'ALTER TABLE `track_point_archive_15` ADD COLUMN `ele` DECIMAL(8,2) DEFAULT NULL COMMENT ''海拔（米）'' AFTER `lng`',
    'SELECT ''track_point_archive_15.ele skipped (table absent or column exists)'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;
