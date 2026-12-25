package com.sportverify.leaderboard.mapper;

import com.sportverify.api.mapmatch.dto.SegmentLeaderboardDTO;
import com.sportverify.api.mapmatch.dto.SegmentEffortDTO;
import org.apache.ibatis.annotations.Delete;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

public interface SegmentEffortMapper {
    record Job(long recordId, int recordVersion) { }
    record JobState(long recordId, int recordVersion, int completedVersion) { }
    record SegmentResultRow(long segmentId, long segmentVersion, double segmentLengthMeters,
                            long elapsedSeconds) { }

    @Insert("""
            INSERT INTO leaderboard_segment_job (record_id, record_version) VALUES (#{id}, #{version})
            ON DUPLICATE KEY UPDATE next_attempt_at = IF(VALUES(record_version) > record_version,
                CURRENT_TIMESTAMP(3), next_attempt_at), record_version = GREATEST(record_version, VALUES(record_version))
            """)
    int enqueue(@Param("id") long recordId, @Param("version") int version);

    @Select("""
            SELECT record_id, record_version FROM leaderboard_segment_job
            WHERE completed_version < record_version AND next_attempt_at <= CURRENT_TIMESTAMP(3)
            ORDER BY next_attempt_at, record_id LIMIT 20
            """)
    List<Job> due();

    @Select("""
            SELECT record_version FROM leaderboard_segment_job WHERE record_id = #{id}
              AND completed_version < record_version FOR UPDATE
            """)
    Integer pendingVersion(@Param("id") long recordId);

    @Update("""
            UPDATE leaderboard_segment_job SET completed_version = #{version}
            WHERE record_id = #{id} AND record_version = #{version}
            """)
    int complete(@Param("id") long id, @Param("version") int version);

    @Update("""
            UPDATE leaderboard_segment_job SET next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 30 SECOND)
            WHERE record_id = #{id} AND record_version = #{version}
            """)
    int defer(@Param("id") long id, @Param("version") int version);

    @Delete("DELETE FROM leaderboard_segment_effort WHERE record_id = #{id}")
    int removeRecord(@Param("id") long recordId);

    @Insert("""
            INSERT INTO leaderboard_segment_effort (record_id, record_version, user_id, segment_id,
                segment_version, length_meters, elapsed_seconds)
            VALUES (#{effort.recordId}, #{recordVersion}, #{effort.userId}, #{effort.segmentId},
                #{effort.segmentVersion}, #{effort.segmentLengthMeters}, #{effort.elapsedSeconds})
            """)
    int insert(@Param("effort") SegmentEffortDTO effort, @Param("recordVersion") int recordVersion);

    @Select("""
            SELECT user_id, elapsed_seconds, record_id, segment_version, length_meters AS segment_length_meters
            FROM (
              SELECT e.*, ROW_NUMBER() OVER (PARTITION BY e.user_id ORDER BY e.elapsed_seconds, e.record_id) AS position_for_user
              FROM leaderboard_segment_effort e JOIN sport_record r ON r.id = e.record_id
              AND r.version = e.record_version AND r.visibility = 0 AND r.status IN (2,5)
              WHERE e.segment_id = #{segmentId} AND e.segment_version = #{version}
            ) best
            WHERE position_for_user = 1 ORDER BY elapsed_seconds, record_id LIMIT #{size}
            """)
    List<SegmentLeaderboardDTO> best(@Param("segmentId") long segmentId,
                                    @Param("version") long version, @Param("size") int size);

    /** 某条记录当前的赛段核验任务（无任务行返回 null）。 */
    @Select("SELECT record_id, record_version, completed_version FROM leaderboard_segment_job "
            + "WHERE record_id = #{id}")
    JobState jobState(@Param("id") long recordId);

    /** 某条记录指定版本已持久化的正式赛段成绩（按耗时升序）。 */
    @Select("""
            SELECT segment_id, segment_version, length_meters AS segment_length_meters, elapsed_seconds
            FROM leaderboard_segment_effort
            WHERE record_id = #{recordId} AND record_version = #{recordVersion}
            ORDER BY elapsed_seconds, segment_id, segment_version
            """)
    List<SegmentResultRow> effortsForRecord(@Param("recordId") long recordId,
                                            @Param("recordVersion") int recordVersion);
}
