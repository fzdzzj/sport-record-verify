package com.sportverify.record.mapper;

import com.sportverify.record.entity.RecordOutboxEntry;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

public interface RecordOutboxMapper {
    @Select("SELECT COUNT(*) FROM record_event_outbox WHERE delivery_status = 'EXHAUSTED'")
    long countExhausted();

    @Insert("""
            INSERT INTO record_event_outbox
              (event_id, record_id, user_id, event_type, record_version, record_status, trace_id)
            VALUES (#{eventId}, #{recordId}, #{userId}, #{eventType}, #{recordVersion}, #{recordStatus}, #{traceId})
            """)
    int insert(RecordOutboxEntry entry);

    @Select("""
            SELECT event_id, record_id, user_id, event_type, record_version,
                   record_status, trace_id, created_at, attempts
            FROM record_event_outbox
            WHERE delivery_status = 'PENDING' AND next_attempt_at <= CURRENT_TIMESTAMP(3)
            ORDER BY next_attempt_at, event_id
            LIMIT #{size}
            """)
    List<RecordOutboxEntry> selectDue(@Param("size") int size);

    @Update("""
            UPDATE record_event_outbox
            SET attempts = attempts + 1, next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 60 SECOND)
            WHERE event_id = #{id} AND attempts = #{attempts} AND delivery_status = 'PENDING'
              AND next_attempt_at <= CURRENT_TIMESTAMP(3)
            """)
    int claim(@Param("id") String id, @Param("attempts") int attempts);

    @Update("""
            UPDATE record_event_outbox SET delivery_status = 'SENT', sent_at = CURRENT_TIMESTAMP(3)
            WHERE event_id = #{id} AND attempts = #{attempt} AND delivery_status = 'PENDING'
            """)
    int markSent(@Param("id") String id, @Param("attempt") int attempt);

    @Update("""
            UPDATE record_event_outbox
            SET next_attempt_at = DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL #{delaySeconds} SECOND)
            WHERE event_id = #{id} AND attempts = #{attempt} AND delivery_status = 'PENDING'
            """)
    int defer(@Param("id") String id, @Param("attempt") int attempt, @Param("delaySeconds") int delaySeconds);

    @Update("""
            UPDATE record_event_outbox SET delivery_status = 'EXHAUSTED'
            WHERE event_id = #{id} AND attempts = #{attempt} AND delivery_status = 'PENDING'
            """)
    int markExhausted(@Param("id") String id, @Param("attempt") int attempt);
}
