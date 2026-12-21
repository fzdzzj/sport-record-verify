USE record_db;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'sport_record' AND column_name = 'verified_distance_km') = 0,
    'ALTER TABLE `sport_record` ADD COLUMN `verified_distance_km` DECIMAL(8, 2) DEFAULT NULL COMMENT ''有效轨迹核定距离（公里）'' AFTER `distance`',
    'SELECT ''sport_record.verified_distance_km 已存在，跳过'' AS msg');
PREPARE stmt FROM @stmt; EXECUTE stmt; DEALLOCATE PREPARE stmt;
