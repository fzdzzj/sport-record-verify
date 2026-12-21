package com.sportverify.leaderboard.mapper;

import com.sportverify.api.record.dto.LeaderboardRecordSource;
import org.apache.ibatis.annotations.Delete;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

import java.util.List;

/** Writes only local read-model tables in leaderboard_db. */
public interface LeaderboardSourceMapper {
    @Select("SELECT DATABASE()")
    String currentSchema();
    @Select("SELECT version FROM sport_record WHERE id = #{id} FOR UPDATE")
    Integer currentVersion(@Param("id") long recordId);

    @Insert("""
            INSERT INTO sport_record (id, user_id, status, version, visibility, sport_type, distance,
                verified_distance_km, valid_coverage_ratio)
            VALUES (#{id}, #{userId}, #{status}, #{version}, #{visibility}, #{sportType},
                #{distance}, #{verifiedDistanceKm}, #{validCoverageRatio})
            ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), status = VALUES(status),
                visibility = VALUES(visibility), sport_type = VALUES(sport_type), distance = VALUES(distance),
                verified_distance_km = VALUES(verified_distance_km),
                valid_coverage_ratio = VALUES(valid_coverage_ratio), version = VALUES(version)
            """)
    int saveRecord(LeaderboardRecordSource source);

    @Insert("""
            INSERT INTO club_distance_contribution (record_id, club_id, user_id, distance_meters,
                week_start, status, created_at, reversed_at)
            VALUES (#{id}, #{clubId}, #{userId}, #{clubDistanceMeters}, #{clubWeekStart},
                #{clubStatus}, #{clubCreditedAt}, #{clubReversedAt})
            ON DUPLICATE KEY UPDATE club_id = VALUES(club_id), user_id = VALUES(user_id),
                distance_meters = VALUES(distance_meters), week_start = VALUES(week_start),
                status = VALUES(status), created_at = VALUES(created_at), reversed_at = VALUES(reversed_at)
            """)
    int saveClub(LeaderboardRecordSource source);

    @Delete("DELETE FROM club_distance_contribution WHERE record_id = #{id}")
    int deleteClub(@Param("id") long recordId);

    @Select("""
            (SELECT id FROM sport_record WHERE id > #{afterId} AND status IS NOT NULL ORDER BY id LIMIT #{limit})
            UNION ALL
            (SELECT lc.record_id AS id FROM leaderboard_contribution lc
                WHERE lc.record_id > #{afterId} AND lc.status = #{active}
                AND NOT EXISTS (SELECT 1 FROM sport_record sr WHERE sr.id = lc.record_id)
                ORDER BY lc.record_id LIMIT #{limit})
            ORDER BY id LIMIT #{limit}
            """)
    List<Long> localIds(@Param("afterId") long afterId, @Param("limit") int limit, @Param("active") int active);
}
