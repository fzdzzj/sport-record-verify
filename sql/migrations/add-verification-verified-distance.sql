USE verify_db;

SET @stmt := IF(
    EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_schema = DATABASE() AND table_name = 'verification_result'
              AND column_name = 'verified_distance_km'),
    'SELECT ''verification_result.verified_distance_km 已存在，跳过'' AS msg',
    'ALTER TABLE `verification_result` ADD COLUMN `verified_distance_km` DECIMAL(8, 2) DEFAULT NULL COMMENT ''初判核定里程（公里），NULL 表示历史未核定'' AFTER `score`');
PREPARE stmt FROM @stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
