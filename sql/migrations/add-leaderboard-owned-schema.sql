CREATE DATABASE IF NOT EXISTS leaderboard_db DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE leaderboard_db;

CREATE TABLE IF NOT EXISTS leaderboard_contribution LIKE record_db.leaderboard_contribution;
CREATE TABLE IF NOT EXISTS leaderboard_daily_summary LIKE record_db.leaderboard_daily_summary;
CREATE TABLE IF NOT EXISTS club_distance_contribution LIKE record_db.club_distance_contribution;

CREATE TABLE IF NOT EXISTS sport_record (
    id BIGINT NOT NULL,
    user_id BIGINT DEFAULT NULL,
    status TINYINT DEFAULT NULL,
    version INT NOT NULL,
    visibility TINYINT DEFAULT NULL,
    sport_type TINYINT DEFAULT NULL,
    distance DECIMAL(8,2) DEFAULT NULL,
    verified_distance_km DECIMAL(8,2) DEFAULT NULL,
    valid_coverage_ratio DECIMAL(5,4) DEFAULT NULL,
    PRIMARY KEY (id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COMMENT='Leaderboard-owned record source projection';

CREATE TABLE IF NOT EXISTS leaderboard_segment_job (
    record_id BIGINT NOT NULL,
    record_version INT NOT NULL,
    completed_version INT NOT NULL DEFAULT -1,
    next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (record_id),
    KEY idx_segment_job_due (next_attempt_at, record_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;

CREATE TABLE IF NOT EXISTS leaderboard_segment_effort (
    record_id BIGINT NOT NULL,
    record_version INT NOT NULL,
    user_id BIGINT NOT NULL,
    segment_id BIGINT NOT NULL,
    segment_version BIGINT NOT NULL,
    length_meters DOUBLE NOT NULL,
    elapsed_seconds BIGINT NOT NULL,
    PRIMARY KEY (record_id, segment_id, segment_version),
    KEY idx_segment_rank (segment_id, segment_version, user_id, elapsed_seconds)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;

CREATE TABLE IF NOT EXISTS leaderboard_projection_retry (
    record_id BIGINT NOT NULL,
    record_version INT NOT NULL DEFAULT 0,
    attempts INT NOT NULL DEFAULT 1,
    next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    last_error VARCHAR(255) DEFAULT NULL,
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (record_id),
    KEY idx_projection_retry_due (next_attempt_at, record_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COMMENT='Failed projection retries until source read succeeds';
