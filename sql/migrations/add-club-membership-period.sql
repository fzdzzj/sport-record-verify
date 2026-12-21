USE user_db;

CREATE TABLE IF NOT EXISTS club_membership_period (
    member_id BIGINT NOT NULL,
    user_id BIGINT NOT NULL,
    club_id BIGINT NOT NULL,
    joined_at DATETIME(3) NOT NULL,
    ended_at DATETIME(3) DEFAULT NULL,
    PRIMARY KEY (member_id),
    KEY idx_membership_user_time (user_id, joined_at)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;

INSERT IGNORE INTO club_membership_period (member_id, user_id, club_id, joined_at)
SELECT id, user_id, club_id, joined_at FROM club_member;
