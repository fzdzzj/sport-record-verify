-- ============================================================
-- 路网表结构（mapmatch-service 道路拓扑匹配，见 ADR-0006）
-- 由 scripts/mapmatch/import-road-network.sh 在数据导入前执行：
-- 全部 IF NOT EXISTS / IF NOT EXISTS，幂等可重跑；数据重灌由脚本侧 TRUNCATE 完成
-- ============================================================

-- PostGIS 扩展：提供 geometry 类型 / GIST 索引 / ST_* 空间函数
CREATE EXTENSION IF NOT EXISTS postgis;

BEGIN;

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

LOCK TABLE road_edge IN SHARE ROW EXCLUSIVE MODE;

-- GIST 空间索引：候选边查询 ST_DWithin(geom, 点, 半径) 的性能前提——
-- 无索引则每次匹配对全表两两求距，索引后按 R-Tree 包围盒剪枝，单点查询毫秒级
CREATE INDEX IF NOT EXISTS idx_road_edge_geom ON road_edge USING GIST (geom);

COMMENT ON COLUMN road_edge.road_level   IS '道路等级：1=高速/快速 2=主干 3=次干 4=支路/居住 5=步行/骑行/林间道';
COMMENT ON COLUMN road_edge.geom         IS '道路折线 LINESTRING(WGS84)，匹配时 ST_DWithin 走 GIST 索引预筛候选边';

-- ============================================================
-- 路网缓存失效守卫（单行 MVCC 修订号 + 语句级触发器）：
-- 仅在 road_edge 或 road_dataset_metadata 发生实际 DML/TRUNCATE 时递增，
-- 与库内无关表（如 segment）或同实例其他数据库的写入完全隔离。
-- ============================================================
CREATE TABLE IF NOT EXISTS road_dataset_guard (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    revision  BIGINT NOT NULL DEFAULT 1
);

INSERT INTO road_dataset_guard (singleton, revision)
VALUES (TRUE, 1)
ON CONFLICT (singleton) DO UPDATE SET revision = road_dataset_guard.revision + 1;

CREATE OR REPLACE FUNCTION bump_road_dataset_revision() RETURNS TRIGGER AS $$
BEGIN
    UPDATE road_dataset_guard SET revision = revision + 1 WHERE singleton;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER road_edge_revision_trg
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON road_edge
    FOR EACH STATEMENT EXECUTE FUNCTION bump_road_dataset_revision();

-- ============================================================
-- 路网数据集元数据（路网身份拆分，与 road_edge 同一影子表事务原子切换）
--   road_dataset_id   = 'sports-roadnet:v1:' + SHA-256(规范化实际边集 TSV UTF-8)
--   source_osm_sha256 = 原始 OSM XML 文件字节的 SHA-256（裸 64 位小写 hex，不带 sha256: 前缀）
-- 规范化：每条 road_edge 一行 TSV（TAB 分隔）：osm_way_id、highway_type、road_level、ST_AsText(geom)，
-- 按 (osm_way_id ASC, highway_type COLLATE "C" ASC, road_level ASC,
--     ST_AsText(geom) COLLATE "C" ASC) 全序排序，LF 连接且末尾 LF。
-- 导入脚本先写 road_dataset_metadata_staging，再与 road_dataset_metadata 影子表互换。
-- 单行表：singleton 恒为 TRUE（主键 + CHECK 保证至多一行；空表表示旧库回退路径）。
-- ============================================================
CREATE TABLE IF NOT EXISTS road_dataset_metadata (
    singleton          BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    road_dataset_id    TEXT NOT NULL CHECK (road_dataset_id ~ '^sports-roadnet:v1:[0-9a-f]{64}$'),
    source_osm_sha256  VARCHAR(64) NOT NULL CHECK (source_osm_sha256 ~ '^[0-9a-f]{64}$'),
    edge_count         BIGINT NOT NULL CHECK (edge_count >= 0),
    track_count        BIGINT NOT NULL CHECK (track_count >= 0),
    total_meters       DOUBLE PRECISION,
    importer           TEXT NOT NULL,
    imported_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

LOCK TABLE road_dataset_metadata IN SHARE ROW EXCLUSIVE MODE;

COMMENT ON TABLE road_dataset_metadata IS
    '当前 road_edge 边集的身份：road_dataset_id 是实际边集内容摘要，source_osm_sha256 是原始 OSM 文件哈希（仅溯源），随影子表原子切换';
COMMENT ON COLUMN road_dataset_metadata.road_dataset_id IS
    '实际路网 ID：sports-roadnet:v1: + SHA-256(规范化边集 TSV UTF-8)';
COMMENT ON COLUMN road_dataset_metadata.source_osm_sha256 IS
    '原始 OSM XML 文件字节 SHA-256，裸 64 位小写十六进制（与 API/证据的 sourceOsmSha256 一致）';
COMMENT ON COLUMN road_dataset_metadata.track_count IS
    'highway_type=track 的边数（旧 7,621 边为 0；候选 7,676 边为 55）';

CREATE OR REPLACE TRIGGER road_dataset_metadata_revision_trg
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON road_dataset_metadata
    FOR EACH STATEMENT EXECUTE FUNCTION bump_road_dataset_revision();

COMMIT;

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
