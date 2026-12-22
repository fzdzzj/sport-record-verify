package com.sportverify.leaderboard.mapper;

import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Select;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Method;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Guards the deadlock-avoidance SQL contract for the local read-model source sync. */
class LeaderboardSourceMapperSqlContractTest {

    @Test
    void currentVersionIsPlainSnapshotReadWithoutForUpdateGapLock() throws Exception {
        Method method = LeaderboardSourceMapper.class.getMethod("currentVersion", long.class);
        Select select = method.getAnnotation(Select.class);
        assertNotNull(select);
        String sql = String.join(" ", select.value()).toUpperCase();
        assertTrue(sql.contains("SELECT VERSION FROM SPORT_RECORD"),
                "must read the local snapshot version: " + sql);
        assertFalse(sql.contains("FOR UPDATE"),
                "absent-row FOR UPDATE takes a gap lock that deadlocks concurrent inserts: " + sql);
    }

    @Test
    void saveRecordKeepsVersionMonotonicAndNeverUsesForUpdate() throws Exception {
        Method method = LeaderboardSourceMapper.class.getMethod("saveRecord",
                com.sportverify.api.record.dto.LeaderboardRecordSource.class);
        Insert insert = method.getAnnotation(Insert.class);
        assertNotNull(insert);
        String sql = String.join(" ", insert.value()).toUpperCase();
        assertTrue(sql.contains("IF(VALUES(VERSION) >= VERSION"),
                "older source snapshots must not overwrite newer local state: " + sql);
        assertTrue(sql.contains("VERSION = GREATEST(VERSION, VALUES(VERSION))"),
                "local version must be monotonic: " + sql);
        assertFalse(sql.contains("FOR UPDATE"),
                "upsert must not rely on a locking read: " + sql);
    }
}
