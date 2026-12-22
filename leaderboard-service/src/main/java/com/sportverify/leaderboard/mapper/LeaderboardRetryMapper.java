package com.sportverify.leaderboard.mapper;

import org.apache.ibatis.annotations.Delete;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

import java.util.List;

/** Durable retry queue for projection refreshes that exhausted MQ attempts. */
public interface LeaderboardRetryMapper {

    @Insert("""
            INSERT INTO leaderboard_projection_retry
                (record_id, record_version, attempts, next_attempt_at, last_error)
            VALUES (#{recordId}, #{recordVersion}, 1, CURRENT_TIMESTAMP(3), #{lastError})
            ON DUPLICATE KEY UPDATE
                record_version = GREATEST(record_version, VALUES(record_version)),
                attempts = attempts + 1,
                next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 2 SECOND),
                last_error = VALUES(last_error),
                updated_at = CURRENT_TIMESTAMP(3)
            """)
    int enqueue(@Param("recordId") long recordId, @Param("recordVersion") int recordVersion,
                @Param("lastError") String lastError);

    @Select("""
            SELECT record_id, record_version, attempts
            FROM leaderboard_projection_retry
            WHERE next_attempt_at <= CURRENT_TIMESTAMP(3)
            ORDER BY next_attempt_at, record_id
            LIMIT #{limit}
            """)
    List<ProjectionRetryJob> due(@Param("limit") int limit);

    @Delete("DELETE FROM leaderboard_projection_retry WHERE record_id = #{recordId} AND attempts = #{attempts}")
    int complete(@Param("recordId") long recordId, @Param("attempts") int attempts);

    /** Mapper projection row; attempts is used as an optimistic delete token. */
    class ProjectionRetryJob {
        private Long recordId;
        private Integer recordVersion;
        private Integer attempts;

        public Long getRecordId() {
            return recordId;
        }

        public void setRecordId(Long recordId) {
            this.recordId = recordId;
        }

        public Integer getRecordVersion() {
            return recordVersion;
        }

        public void setRecordVersion(Integer recordVersion) {
            this.recordVersion = recordVersion;
        }

        public Integer getAttempts() {
            return attempts;
        }

        public void setAttempts(Integer attempts) {
            this.attempts = attempts;
        }
    }
}
