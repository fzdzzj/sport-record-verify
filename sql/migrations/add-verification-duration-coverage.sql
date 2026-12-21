USE verify_db;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE()
     AND table_name = 'verification_result' AND column_name = 'verified_duration_seconds') = 0,
    'ALTER TABLE verification_result ADD COLUMN verified_duration_seconds INT DEFAULT NULL',
    'SELECT ''verified_duration_seconds already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE()
     AND table_name = 'verification_result' AND column_name = 'valid_coverage_ratio') = 0,
    'ALTER TABLE verification_result ADD COLUMN valid_coverage_ratio DECIMAL(5,4) DEFAULT NULL',
    'SELECT ''valid_coverage_ratio already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;
