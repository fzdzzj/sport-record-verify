package com.sportverify.leaderboard.mapper;

import org.apache.ibatis.annotations.Delete;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Select;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Method;

import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Guards durable failed-projection retry SQL semantics. */
class LeaderboardRetryMapperSqlContractTest {

    @Test
    void enqueueUpsertsWithAttemptIncrementAndShortRetryDelay() throws Exception {
        Method method = LeaderboardRetryMapper.class.getMethod("enqueue",
                long.class, int.class, String.class);
        Insert insert = method.getAnnotation(Insert.class);
        assertNotNull(insert);
        String sql = String.join(" ", insert.value());
        assertTrue(sql.contains("ON DUPLICATE KEY UPDATE"));
        assertTrue(sql.contains("attempts = attempts + 1"));
        assertTrue(sql.contains("INTERVAL 2 SECOND"),
                "retry delay must stay small enough to recover after an API outage");
    }

    @Test
    void dueSelectsOnlyReadyRowsWithBoundedBatch() throws Exception {
        Method method = LeaderboardRetryMapper.class.getMethod("due", int.class);
        Select select = method.getAnnotation(Select.class);
        assertNotNull(select);
        String sql = String.join(" ", select.value());
        assertTrue(sql.contains("WHERE next_attempt_at <= CURRENT_TIMESTAMP(3)"));
        assertTrue(sql.contains("LIMIT #{limit}"));
    }

    @Test
    void completeDeletesOnlyTheObservedOptimisticAttempt() throws Exception {
        Method method = LeaderboardRetryMapper.class.getMethod("complete", long.class, int.class);
        Delete delete = method.getAnnotation(Delete.class);
        assertNotNull(delete);
        String sql = String.join(" ", delete.value());
        assertTrue(sql.contains("record_id = #{recordId} AND attempts = #{attempts}"),
                "a concurrent failure increments attempts and must not be deleted by an older worker");
    }
}
