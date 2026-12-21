-- leaderboard-service 正式回退路径：切换 Nacos 指针前必须为 0 的就绪查询。
-- 在共享的 MySQL（root 或同时可只读 record_db 与 leaderboard_db 的账号）执行。
-- 服务自身只使用 leaderboard_db DML 账号；record_db 只读核对由发布者执行。

-- P1. 版本化源快照已追平 record_db.sport_record（应返回 0）
SELECT COUNT(*) AS projection_mismatch
FROM record_db.sport_record s
LEFT JOIN leaderboard_db.sport_record p ON p.id = s.id
WHERE s.status IS NOT NULL AND (
  p.id IS NULL OR p.version <> s.version OR p.status <> s.status
  OR p.visibility <> s.visibility OR p.user_id <> s.user_id
  OR p.sport_type <> s.sport_type OR p.distance <> s.distance
  OR NOT (p.verified_distance_km <=> s.verified_distance_km)
  OR NOT (p.valid_coverage_ratio <=> s.valid_coverage_ratio)
);

-- P2. 所有通过且里程为正的记录，贡献锚点恰好 ACTIVE 且金额一致（应返回 0）
SELECT COUNT(*) AS contribution_mismatch
FROM record_db.sport_record s
LEFT JOIN leaderboard_db.leaderboard_contribution c ON c.record_id = s.id
WHERE s.status IN (2, 5) AND s.visibility = 0 AND COALESCE(s.verified_distance_km, s.distance, 0) > 0
  AND (c.record_id IS NULL OR c.status <> 0 OR c.user_id <> s.user_id
       OR c.distance <> COALESCE(s.verified_distance_km, s.distance));

-- P3. 不存在仍为 ACTIVE 但已不合格/已删除记录的贡献（应返回 0）
SELECT COUNT(*) AS ineligible_active
FROM leaderboard_db.leaderboard_contribution c
LEFT JOIN leaderboard_db.sport_record r ON r.id = c.record_id
WHERE c.status = 0 AND (
  r.id IS NULL OR r.status IS NULL OR r.status NOT IN (2, 5) OR COALESCE(r.visibility, -1) <> 0
  OR COALESCE(r.verified_distance_km, r.distance, 0) <= 0
);

-- P4. 赛段投影任务已追平（要求 scheduler 接管后为 0）
SELECT COUNT(*) AS pending_segment_jobs
FROM leaderboard_db.leaderboard_segment_job
WHERE completed_version < record_version;

-- P5. 版本事件消费组位点差（应由
--     sh mqadmin consumerProgress -n rocketmq-namesrv:9876 -g <group>
--     的 "Consume Diff Total: 0" 确认；DB 侧至少检查已提交事件均投影完成）

-- P6. Redis 热榜与 ACTIVE 汇总一致（抽样：对每个用户比较）
-- SELECT user_id, SUM(distance) AS expected FROM leaderboard_db.leaderboard_contribution
-- WHERE status = 0 GROUP BY user_id;
-- 然后在共享 Redis 执行 ZSCORE leaderboard:overall <userId> 对比。
