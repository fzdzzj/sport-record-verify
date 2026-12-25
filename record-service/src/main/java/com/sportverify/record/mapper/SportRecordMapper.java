package com.sportverify.record.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.sportverify.api.record.dto.StatusCallbackDTO;
import com.sportverify.api.record.dto.LeaderboardRecordSource;
import com.sportverify.record.dto.RecordAggDTO;
import com.sportverify.record.entity.SportRecord;
import java.util.List;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

/**
 * 运动记录 Mapper（record_db.sport_record）。
 */
public interface SportRecordMapper extends BaseMapper<SportRecord> {

    /**
     * 乐观锁状态迁移（审批版 §5.1 并发控制唯一依据，规范「校验状态机」）：
     * {@code UPDATE sport_record SET status=?, version=version+1 WHERE id=? AND status=? AND version=?}
     *
     * @return 影响行数；0 表示并发冲突（状态或版本已变更），调用方报 3003 或重试
     */
    @Update("UPDATE sport_record SET status = #{toStatus}, version = version + 1 " +
            "WHERE id = #{id} AND status = #{fromStatus} AND version = #{version}")
    int updateStatus(@Param("id") Long id,
                     @Param("fromStatus") Integer fromStatus,
                     @Param("toStatus") Integer toStatus,
                     @Param("version") Integer version);

    @Update("""
            UPDATE sport_record SET status = #{toStatus}, version = version + 1,
                verified_distance_km = #{verifiedDistanceKm},
                verified_duration_seconds = #{verifiedDurationSeconds},
                valid_coverage_ratio = #{validCoverageRatio},
                initial_verdict_visible_at = CURRENT_TIMESTAMP(3)
            WHERE id = #{recordId} AND status = #{fromStatus} AND version = #{version}
            """)
    int applyInitialVerdict(StatusCallbackDTO callback);

    @Update("""
            UPDATE sport_record SET status = #{toStatus}, version = version + 1, appeal_reason = #{reason}
            WHERE id = #{id} AND status = #{fromStatus} AND version = #{version} AND archived = 0
              AND (initial_verdict_visible_at IS NULL
                   OR initial_verdict_visible_at > DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL #{windowDays} DAY))
            """)
    int openAppeal(@Param("id") Long id, @Param("fromStatus") int fromStatus,
                   @Param("toStatus") int toStatus, @Param("version") int version,
                   @Param("reason") String reason, @Param("windowDays") long windowDays);

    /**
     * 认证用户范围内查询，重复插入失败后用锁定读避开事务早先取得的快照。
     */
    @Select("""
            <script>
            SELECT * FROM sport_record WHERE user_id = #{userId} AND request_id = #{requestId}
            <if test='currentRead'>FOR UPDATE</if>
            </script>
            """)
    SportRecord selectByRequestId(@Param("userId") Long userId, @Param("requestId") String requestId,
                                  @Param("currentRead") boolean currentRead);

    /**
     * 按用户 + 活动身份指纹查询（新请求键重新导入同一活动时定位已有记录）。
     *
     * <p>{@code currentRead=true} 时追加 {@code FOR UPDATE}：提交插入撞活动唯一键
     * （DuplicateKeyException）后，事务早先的快照读看不到并发事务刚提交的行，必须用
     * 当前读（锁定读）回查原记录；前置查重用 {@code false} 即可。</p>
     */
    @Select("""
            <script>
            SELECT * FROM sport_record WHERE user_id = #{userId} AND activity_fingerprint = #{activityFingerprint}
            <if test='currentRead'>FOR UPDATE</if>
            </script>
            """)
    SportRecord selectByActivityFingerprint(@Param("userId") Long userId,
                                            @Param("activityFingerprint") String activityFingerprint,
                                            @Param("currentRead") boolean currentRead);

    @Select("SELECT * FROM sport_record WHERE id = #{id} FOR UPDATE")
    SportRecord selectByIdForUpdate(@Param("id") Long id);

    @Select("""
            SELECT r.id, r.user_id, r.status, r.version, r.visibility, r.sport_type, r.distance,
                   r.verified_distance_km, r.valid_coverage_ratio, c.club_id, c.status AS club_status,
                   c.distance_meters AS club_distance_meters, c.week_start AS club_week_start,
                   c.created_at AS club_credited_at, c.reversed_at AS club_reversed_at
            FROM sport_record r LEFT JOIN club_distance_contribution c ON c.record_id = r.id WHERE r.id = #{id}
            """)
    LeaderboardRecordSource leaderboardSource(@Param("id") long id);

    @Select("SELECT id FROM sport_record WHERE id > #{afterId} ORDER BY id LIMIT #{limit}")
    List<Long> leaderboardSourceIds(@Param("afterId") long afterId, @Param("limit") int limit);

    @Select("SELECT COALESCE(TIMESTAMPDIFF(SECOND, MIN(created_at), CURRENT_TIMESTAMP), 0) "
            + "FROM sport_record WHERE status IN (0, 1, 7)")
    long oldestPendingSeconds();


    /**
     * 单行汇总该用户的记录总数、通过终态记录数和通过终态里程。里程优先取核定值，
     * 核定值为 NULL 时回退申报值。
     *
     * @param userId     归属用户（归属即身份，唯一过滤条件）
     * @param passStatus 计入「通过」的状态码集合（非空，2=PASSED，5=RE_PASSED）
     * @return 单行聚合结果（无记录时 totalCount=0、totalDistance=0、passCount=0，恒非 null）
     */
    @Select("""
            <script>
            SELECT COUNT(*) AS total_count,
                   COALESCE(SUM(CASE WHEN status IN
                       <foreach item='st' collection='passStatus' open='(' separator=',' close=')'>#{st}</foreach>
                       THEN COALESCE(verified_distance_km, distance) END), 0) AS total_distance,
                   COUNT(CASE WHEN status IN
                       <foreach item='st' collection='passStatus' open='(' separator=',' close=')'>#{st}</foreach>
                       THEN 1 END) AS pass_count
            FROM sport_record WHERE user_id = #{userId}
            </script>
            """)
    RecordAggDTO selectAggByUserId(@Param("userId") Long userId,
                                   @Param("passStatus") List<Integer> passStatus);
}
