-- ============================================================
-- 路网表结构（mapmatch-service 道路拓扑匹配，见 ADR-0006）
-- 由 scripts/mapmatch/import-road-network.sh 在数据导入前执行：
-- 全部 IF NOT EXISTS / IF NOT EXISTS，幂等可重跑；数据重灌由脚本侧 TRUNCATE 完成
-- ============================================================

-- PostGIS 扩展：提供 geometry 类型 / GIST 索引 / ST_* 空间函数
CREATE EXTENSION IF NOT EXISTS postgis;

-- 道路边表：一行 = 一条 OSM way 折线（道路边）。匹配算法以「边」为吸附目标，
-- 不建顶点表/连通图——最近边投影只需要折线几何与点到线段垂距，拓扑连通性是 HMM 进阶的事
CREATE TABLE IF NOT EXISTS road_edge (
    id           BIGSERIAL PRIMARY KEY,          -- 代理主键（重灌 RESTART IDENTITY）
    osm_way_id   BIGINT       NOT NULL,          -- OSM way 原始 ID（溯源/排查用，不唯一约束：重灌期由 TRUNCATE 保证干净）
    name         VARCHAR(128),                   -- 道路名（OSM name 标签，可空：无名支路/匝道）
    highway_type VARCHAR(32)  NOT NULL,          -- 道路类型：OSM highway 标签原值（primary/residential/cycleway...）
    road_level   SMALLINT     NOT NULL,          -- 道路等级 1-5（导入器按类型归档，供 per-road-type 阈值讲设计）
    geom         GEOMETRY(LINESTRING, 4326) NOT NULL  -- 道路折线（WGS84 经纬度，与轨迹点同坐标系免投影转换）
);

-- GIST 空间索引：候选边查询 ST_DWithin(geom, 点, 半径) 的性能前提——
-- 无索引则每次匹配对全表两两求距，索引后按 R-Tree 包围盒剪枝，单点查询毫秒级
CREATE INDEX IF NOT EXISTS idx_road_edge_geom ON road_edge USING GIST (geom);

COMMENT ON COLUMN road_edge.road_level   IS '道路等级：1=高速/快速 2=主干 3=次干 4=支路/居住 5=步行/骑行/林间道';
COMMENT ON COLUMN road_edge.geom         IS '道路折线 LINESTRING(WGS84)，匹配时 ST_DWithin 走 GIST 索引预筛候选边';

-- ============================================================
-- 赛段表（TASK-272 路段挑战与赛段刷榜）：一行 = 一个挑战赛段（KOM 空间主体）
-- 与 road_edge 同库（road_db）同坐标系（WGS84 经纬度），幂等可重跑
-- ============================================================

-- 赛段表：LINESTRING 空间折线（首点=起点、末点=终点，供两段式匹配锚定）
CREATE TABLE IF NOT EXISTS segment (
    id           BIGSERIAL PRIMARY KEY,                   -- 代理主键
    name         VARCHAR(128) NOT NULL,                   -- 赛段名（如「世纪公园内圈 1.2km 冲刺段」）
    sport_type   SMALLINT     NOT NULL DEFAULT 1,         -- 运动类型：1 RUNNING, 2 CYCLING
    distance_m   DOUBLE PRECISION NOT NULL,               -- 标称长度（米），匹配容差基准
    geom         GEOMETRY(LINESTRING, 4326) NOT NULL,     -- 赛段折线（WGS84 经纬度）
    created_at   TIMESTAMP WITHOUT TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- GIST 空间索引：粗筛 ST_DWithin(geom, 轨迹外接矩形, 半径) 的性能前提（语义同 idx_road_edge_geom，
-- R-Tree 包围盒剪枝把全表赛段裁到候选集，精匹放 Java 侧）
CREATE INDEX IF NOT EXISTS idx_segment_geom ON segment USING GIST (geom);

BEGIN;

ALTER TABLE segment ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;
ALTER TABLE segment ADD COLUMN IF NOT EXISTS active_from TIMESTAMPTZ NOT NULL DEFAULT '-infinity';

CREATE TABLE IF NOT EXISTS segment_history (
    segment_id BIGINT NOT NULL REFERENCES segment(id) ON DELETE CASCADE,
    version BIGINT NOT NULL,
    name VARCHAR(128) NOT NULL,
    sport_type SMALLINT NOT NULL,
    distance_m DOUBLE PRECISION NOT NULL,
    geom GEOMETRY(LINESTRING, 4326) NOT NULL,
    active_from TIMESTAMPTZ NOT NULL,
    active_until TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (segment_id, version)
);
CREATE INDEX IF NOT EXISTS idx_segment_history_geom ON segment_history USING GIST (geom);

CREATE OR REPLACE FUNCTION bump_segment_version() RETURNS TRIGGER AS $$
BEGIN
    IF NEW.geom IS DISTINCT FROM OLD.geom OR NEW.distance_m IS DISTINCT FROM OLD.distance_m
        OR NEW.sport_type IS DISTINCT FROM OLD.sport_type THEN
        NEW.version := OLD.version + 1;
        NEW.active_from := GREATEST(clock_timestamp(), OLD.active_from + INTERVAL '1 microsecond');
        INSERT INTO segment_history (segment_id, version, name, sport_type, distance_m, geom, active_from, active_until)
        VALUES (OLD.id, OLD.version, OLD.name, OLD.sport_type, OLD.distance_m, OLD.geom, OLD.active_from, NEW.active_from);
    ELSE
        NEW.version := OLD.version;
        NEW.active_from := OLD.active_from;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS segment_revision ON segment;
CREATE TRIGGER segment_revision BEFORE UPDATE ON segment FOR EACH ROW EXECUTE FUNCTION bump_segment_version();

COMMIT;

COMMENT ON TABLE  segment              IS '挑战赛段表（TASK-272 KOM 赛段刷榜）：LINESTRING 折线 + 标称长度';
COMMENT ON COLUMN segment.sport_type   IS '运动类型：1=RUNNING 2=CYCLING';
COMMENT ON COLUMN segment.distance_m   IS '标称长度（米）：完赛判定容差（±25%）的分母基准';
COMMENT ON COLUMN segment.geom         IS '赛段折线 LINESTRING(WGS84)，粗筛 ST_DWithin 走 GIST 索引预筛候选赛段';
