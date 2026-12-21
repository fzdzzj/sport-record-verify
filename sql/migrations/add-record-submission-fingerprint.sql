USE record_db;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'sport_record' AND column_name = 'request_fingerprint') = 0,
    'ALTER TABLE sport_record ADD COLUMN request_fingerprint CHAR(64) DEFAULT NULL COMMENT ''申报内容指纹''',
    'SELECT ''request_fingerprint already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = 'sport_record' AND index_name = 'uk_user_request_id') = 0,
    'ALTER TABLE sport_record ADD UNIQUE KEY uk_user_request_id (user_id, request_id)',
    'SELECT ''uk_user_request_id already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = 'sport_record' AND index_name = 'uk_request_id') > 0,
    'ALTER TABLE sport_record DROP INDEX uk_request_id',
    'SELECT ''uk_request_id already absent''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;
