USE verify_db;

SET @stmt := IF(
    EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_schema = DATABASE() AND table_name = 'verification_result'
              AND column_name = 'business_reason_code'),
    'SELECT ''verification_result.business_reason_code 已存在，跳过'' AS msg',
    'ALTER TABLE `verification_result` ADD COLUMN `business_reason_code` VARCHAR(32) DEFAULT NULL COMMENT ''稳定业务原因码（初判；历史行可为空）'' AFTER `valid_coverage_ratio`');
PREPARE stmt FROM @stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
