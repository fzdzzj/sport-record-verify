USE record_db;

-- 补齐历史已提交但一直没有进入 VERIFYING 的记录。
START TRANSACTION;
INSERT INTO record_event_outbox (event_id, record_id, user_id, event_type, record_version)
SELECT UUID(), r.id, r.user_id, 'SUBMITTED', 0
FROM sport_record r
WHERE r.status = 0
  AND NOT EXISTS (SELECT 1 FROM record_event_outbox o
                  WHERE o.record_id = r.id AND o.event_type = 'SUBMITTED' AND o.record_version = 0);
UPDATE sport_record r SET status = 1, version = version + 1
WHERE r.status = 0
  AND EXISTS (SELECT 1 FROM record_event_outbox o
              WHERE o.record_id = r.id AND o.event_type = 'SUBMITTED' AND o.record_version = 0);
COMMIT;
