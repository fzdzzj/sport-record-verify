USE verify_db;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE()
     AND table_name = 'verification_result' AND column_name = 'initial_verdict') = 0,
    'ALTER TABLE `verification_result` ADD COLUMN `initial_verdict` TINYINT DEFAULT NULL COMMENT ''初判结论（终判改判后仍保留）'' AFTER `verdict`',
    'SELECT ''verification_result.initial_verdict already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;

SET @statement := IF(
    (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE()
     AND table_name = 'appeal' AND column_name = 'reviewed_at') = 0,
    'ALTER TABLE `appeal` ADD COLUMN `reviewed_at` DATETIME DEFAULT NULL COMMENT ''终判时间'' AFTER `created_at`',
    'SELECT ''appeal.reviewed_at already present''');
PREPARE migration FROM @statement; EXECUTE migration; DEALLOCATE PREPARE migration;

-- 已有终判行没有独立初判列。证据 JSON 保留了首次判定的 verdict，
-- 改判通过后仍可据此恢复初判（缺失证据时回退当前 verdict）。
UPDATE verification_result
SET initial_verdict = CASE UPPER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(rule_hits, '$.verdict')), ''))
        WHEN 'PASSED' THEN 1
        WHEN 'REJECTED' THEN 2
        ELSE verdict
    END
WHERE initial_verdict IS NULL AND verdict IN (1, 2);
