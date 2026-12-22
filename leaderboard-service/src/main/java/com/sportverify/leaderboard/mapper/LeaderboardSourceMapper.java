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
    /**
     * Plain snapshot read. The record-level Redis lock serializes writers; a locking
     * read on an absent primary key takes a gap lock and two adjacent missing rows can
     * deadlock each other on the following insert.
     */
    @Select("SELECT version FROM sport_record WHERE id = #{id}")
    Integer currentVersion(@Param("id") long recordId);

    @Insert("""
            INSERT INTO sport_record (id, user_id, status, version, visibility, sport_type, distance,
                verified_distance_km, valid_coverage_ratio)
            VALUES (#{id}, #{userId}, #{status}, #{version}, #{visibility}, #{sportType},
                #{distance}, #{verifiedDistanceKm}, #{validCoverageRatio})
            ON DUPLICATE KEY UPDATE
                user_id = IF(VALUES(version) >= version, VALUES(user_id), user_id),
                status = IF(VALUES(version) >= version, VALUES(status), status),
                visibility = IF(VALUES(version) >= version, VALUES(visibility), visibility),
                sport_type = IF(VALUES(version) >= version, VALUES(sport_type), sport_type),
                distance = IF(VALUES(version) >= version, VALUES(distance), distance),
                verified_distance_km = IF(VALUES(version) >= version, VALUES(verified_distance_km), verified_distance_km),
                valid_coverage_ratio = IF(VALUES(version) >= version, VALUES(valid_coverage_ratio), valid_coverage_ratio),
                version = GREATEST(version, VALUES(version))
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
