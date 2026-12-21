USE record_db;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE()
     AND table_name = 'sport_record' AND column_name = 'verified_duration_seconds') = 0,
    'ALTER TABLE sport_record ADD COLUMN verified_duration_seconds INT DEFAULT NULL COMMENT ''有效轨迹核定时长（秒）''',
    'SELECT ''verified_duration_seconds already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE()
     AND table_name = 'sport_record' AND column_name = 'valid_coverage_ratio') = 0,
    'ALTER TABLE sport_record ADD COLUMN valid_coverage_ratio DECIMAL(5,4) DEFAULT NULL COMMENT ''有效采样时间覆盖率''',
    'SELECT ''valid_coverage_ratio already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE()
     AND table_name = 'sport_record' AND column_name = 'initial_verdict_visible_at') = 0,
    'ALTER TABLE sport_record ADD COLUMN initial_verdict_visible_at DATETIME(3) DEFAULT NULL COMMENT ''初判结果生效时间''',
    'SELECT ''initial_verdict_visible_at already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;

-- Historic rejection visibility time was never persisted. Start a migration grace window once.
UPDATE sport_record SET initial_verdict_visible_at = CURRENT_TIMESTAMP(3)
WHERE status = 3 AND initial_verdict_visible_at IS NULL;
