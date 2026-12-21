USE record_db;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE()
     AND table_name = 'sport_record' AND column_name = 'appeal_reason') = 0,
    'ALTER TABLE sport_record ADD COLUMN appeal_reason VARCHAR(500) DEFAULT NULL COMMENT ''记录服务受理的首次申诉理由''',
    'SELECT ''appeal_reason already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;
