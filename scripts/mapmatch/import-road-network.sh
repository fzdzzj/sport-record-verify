#!/usr/bin/env bash
# ============================================================
# OSM 路网导入脚本（mapmatch-service 路网匹配，见 ADR-0006）
#
# 流程：下载单城市 OSM 路网切片（Overpass API，默认上海·人民广场周边）
#       → PostGIS 建表 + GIST 索引（幂等 IF NOT EXISTS，含影子表克隆）
#       → 影子表重灌（主表零锁）+ 单事务 RENAME 原子切换 → 抽样自验
#
# 幂等口径：建表幂等（IF NOT EXISTS）；数据重跑 = 影子表 TRUNCATE 后覆盖刷新 + RENAME
# 原子切换（E17-②，替代原主表 TRUNCATE+重灌的分钟级阻塞窗口——RENAME 只持毫秒级字典锁，
# 读侧对该表零感知）；切片文件已存在则跳过下载（FORCE=1 强制重下）。整个脚本可反复执行。
#
# 用法：
#   bash scripts/mapmatch/import-road-network.sh
# 环境变量（均有默认值，可覆盖）：
#   OVERPASS_URL  Overpass API 地址（默认 https://overpass-api.de/api/interpreter，
#                 被限流时可换镜像 https://overpass.kumi.systems/api/interpreter）
#   BBOX          切片范围 south,west,north,east（默认覆盖上海人民广场 31.2304,121.4737
#                 —— 压测样本轨迹基准点，路网与既有正负样本同区域）
#   JAVA_BIN      JDK21+ 的 java 可执行文件（单文件源码启动需 11+；PATH 上是 JDK8 时必须显式指定，
#                 如 JAVA_BIN="D:/develop1/jdk21/bin/java"）
#   PG_CONTAINER / PG_USER / PG_DB   PostGIS 容器名 / 账号 / 库名
#   OSM_FILE      切片 XML 路径（默认 scripts/mapmatch/data/shanghai-slice.osm；已存在则跳过下载）
#   IMPORT_PROFILE candidate（默认，白名单含 track，实测 7,676 边）
#                 | legacy-7621（旧白名单排除 track，实测 7,621 边；仅双版回归对比用）
#   NO_DOWNLOAD=1 文件缺失时直接失败、不访问网络（固定文件离线验收用）
# 身份元数据（与 road_edge 同一影子表事务原子切换，存于 road_dataset_metadata 单行表）：
#   road_dataset_id   = 'sports-roadnet:v1:' + SHA-256(规范化实际边集 TSV UTF-8)
#   source_osm_sha256 = 原始 OSM XML 文件字节的 SHA-256（裸 64 位小写 hex，API/证据同值）
#   规范化：每条 road_edge 一行 TSV（四个字段以 TAB 分隔：osm_way_id/highway_type/road_level/ST_AsText(geom)），按
#   (osm_way_id ASC, highway_type COLLATE "C" ASC, road_level ASC,
#    ST_AsText(geom) COLLATE "C" ASC) 全序排序，LF 连接且末尾 LF。
# 数据文件（切片 XML）不入库：落在 scripts/mapmatch/data/（.gitignore 排除），
# 可随时由本脚本重新生成。
# ============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
DATA_DIR="$SCRIPT_DIR/data"
mkdir -p "$DATA_DIR"

OVERPASS_URL="${OVERPASS_URL:-https://overpass-api.de/api/interpreter}"
BBOX="${BBOX:-31.2050,121.4300,31.2550,121.5100}"
JAVA_BIN="${JAVA_BIN:-java}"
PG_CONTAINER="${PG_CONTAINER:-sport-verify-postgis}"
PG_USER="${PG_USER:-postgres}"
PG_DB="${PG_DB:-road_db}"
OSM_FILE="${OSM_FILE:-$DATA_DIR/shanghai-slice.osm}"
IMPORT_PROFILE="${IMPORT_PROFILE:-candidate}"
case "$IMPORT_PROFILE" in
  candidate|legacy-7621) ;;
  *) echo "错误：IMPORT_PROFILE 只支持 candidate / legacy-7621，收到 $IMPORT_PROFILE" >&2; exit 2 ;;
esac

psql() { docker exec -i "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 "$@"; }

echo "[1/4] 检查 PostGIS 容器与库连通性 ..."
if [ "$(docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null)" != "true" ]; then
  echo "错误：容器 $PG_CONTAINER 未运行。请先执行 docker compose up -d postgis" >&2
  exit 1
fi
psql -c "SELECT version();" > /dev/null
psql -c "SELECT postgis_full_version();" > /dev/null   # 确认 postgis 扩展镜像可用

echo "[2/4] 下载 OSM 路网切片（BBOX=$BBOX，已存在则跳过，FORCE=1 强制重下）..."
if [ ! -s "$OSM_FILE" ] || [ "${FORCE:-0}" = "1" ]; then
  if [ "${NO_DOWNLOAD:-0}" = "1" ]; then
    echo "错误：OSM_FILE 不存在或为空且 NO_DOWNLOAD=1（拒绝访问网络）：$OSM_FILE" >&2
    exit 1
  fi
  # Overpass QL：取范围内白名单 highway 的 way（含步行/骑行道，降低沿河/公园真实轨迹误判），
  # (._;>;) 递归补齐 way 引用的 node，out body 输出完整 XML
  QUERY='[out:xml][timeout:180];way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road|pedestrian|footway|cycleway|path|track|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"]('"$BBOX"');(._;>;);out body;'
  curl -sf --retry 2 -m 600 "$OVERPASS_URL" --data-urlencode "data=$QUERY" -o "$OSM_FILE"
  echo "      已下载：$(ls -lh "$OSM_FILE" | awk '{print $5}') → $OSM_FILE"
else
  echo "      复用既有切片：$OSM_FILE"
fi

echo "[3/4] 影子表原子切换导入（E17-②，替代原 TRUNCATE+重灌分钟级窗口）..."
# 幂等建表（road_schema.sql，IF NOT EXISTS）→ 克隆影子表（结构含 GIST 全量克隆）→
# 清影子表（主表 road_edge 零锁）→ 导入器灌影子表 → 单事务 RENAME 原子切换
STAGING_TABLE="road_edge_staging"
METADATA_TABLE="road_dataset_metadata"
METADATA_STAGING_TABLE="road_dataset_metadata_staging"
psql < "$SCRIPT_DIR/road_schema.sql" > /dev/null
psql -c "CREATE TABLE IF NOT EXISTS $STAGING_TABLE (LIKE road_edge INCLUDING ALL);" > /dev/null
psql -c "CREATE TABLE IF NOT EXISTS $METADATA_STAGING_TABLE (LIKE $METADATA_TABLE INCLUDING ALL);" > /dev/null
psql -c "DROP TRIGGER IF EXISTS road_edge_revision_trg ON $STAGING_TABLE; DROP TRIGGER IF EXISTS road_dataset_metadata_revision_trg ON $METADATA_STAGING_TABLE;" > /dev/null
psql -c "TRUNCATE $STAGING_TABLE RESTART IDENTITY;" > /dev/null
psql -c "TRUNCATE $METADATA_STAGING_TABLE;" > /dev/null
# 单文件源码启动跑导入器（目标表 = 影子表），SQL 直接管道进 psql（零中间文件）
"$JAVA_BIN" "$SCRIPT_DIR/OsmImporter.java" "$OSM_FILE" "$STAGING_TABLE" "$IMPORT_PROFILE" | psql > /dev/null

# 源哈希：原始 OSM XML 文件字节的 SHA-256，仅溯源；不参与实际路网 ID。
SOURCE_SHA256="$(sha256sum < "$OSM_FILE")"
SOURCE_SHA256="${SOURCE_SHA256%% *}"
[[ "$SOURCE_SHA256" =~ ^[a-f0-9]{64}$ ]]

# 实际路网 ID：从刚灌完的影子表按规范化边集计算（不读源哈希、不看插入顺序/代理主键/路径）。
CANONICAL_DIGEST="$(psql -At -c "
SELECT encode(sha256(convert_to(
    COALESCE(string_agg(
        osm_way_id::text || E'\t' || highway_type || E'\t' || road_level::text || E'\t' || ST_AsText(geom),
        E'\n' ORDER BY osm_way_id ASC, highway_type COLLATE \"C\" ASC, road_level ASC,
                          ST_AsText(geom) COLLATE \"C\" ASC), '')
    || CASE WHEN count(*) > 0 THEN E'\n' ELSE '' END,
    'UTF8')), 'hex')
FROM $STAGING_TABLE;")"
CANONICAL_DIGEST="$(printf '%s' "$CANONICAL_DIGEST" | tr -d '[:space:]')"
[[ "$CANONICAL_DIGEST" =~ ^[a-f0-9]{64}$ ]]
ROAD_DATASET_ID="sports-roadnet:v1:$CANONICAL_DIGEST"
TABLE_COMMENT="sports-dataset:$ROAD_DATASET_ID"

# 元数据写影子表：road_dataset_id 与 source_osm_sha256 分列，边数/长度取自同一影子表。
psql -v road_dataset_id="$ROAD_DATASET_ID" \
     -v source_osm_sha256="$SOURCE_SHA256" \
     -v importer="OsmImporter.java:$IMPORT_PROFILE" <<'SQL' > /dev/null
TRUNCATE road_dataset_metadata_staging;
INSERT INTO road_dataset_metadata_staging
    (singleton, road_dataset_id, source_osm_sha256, edge_count, track_count, total_meters, importer, imported_at)
SELECT TRUE, :'road_dataset_id', :'source_osm_sha256', count(*),
       count(*) FILTER (WHERE highway_type = 'track'),
       sum(ST_Length(geom::geography)),
       :'importer', now()
FROM road_edge_staging;
SQL

# 单事务原子切换：RENAME 持字典锁毫秒级，替代原 TRUNCATE+重灌的 ACCESS EXCLUSIVE 分钟级窗口，
# 读侧对该表零阻塞感知。serial 序列随 RENAME 归属迁移（owned sequence 自动改名并更新默认值引用），
# 自验段查切换后新表 road_edge 语义不变即为归属正确运行时实证。
# road_edge 与 road_dataset_metadata 在同一个事务里成对 RENAME，快照中永远看到同一版边集/元数据。
psql -v table_comment="$TABLE_COMMENT" <<'SQL' > /dev/null
BEGIN;
ALTER TABLE road_edge RENAME TO road_edge_old;
ALTER TABLE road_edge_staging RENAME TO road_edge;
ALTER TABLE road_edge_old RENAME TO road_edge_staging;
ALTER TABLE road_dataset_metadata RENAME TO road_dataset_metadata_old;
ALTER TABLE road_dataset_metadata_staging RENAME TO road_dataset_metadata;
ALTER TABLE road_dataset_metadata_old RENAME TO road_dataset_metadata_staging;
COMMENT ON TABLE road_edge IS :'table_comment';
DROP TRIGGER IF EXISTS road_edge_revision_trg ON road_edge_staging;
DROP TRIGGER IF EXISTS road_edge_revision_trg ON road_edge;
CREATE TRIGGER road_edge_revision_trg
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON road_edge
    FOR EACH STATEMENT EXECUTE FUNCTION bump_road_dataset_revision();
DROP TRIGGER IF EXISTS road_dataset_metadata_revision_trg ON road_dataset_metadata_staging;
DROP TRIGGER IF EXISTS road_dataset_metadata_revision_trg ON road_dataset_metadata;
CREATE TRIGGER road_dataset_metadata_revision_trg
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON road_dataset_metadata
    FOR EACH STATEMENT EXECUTE FUNCTION bump_road_dataset_revision();
UPDATE road_dataset_guard SET revision = revision + 1 WHERE singleton;
COMMIT;
SQL

echo "[4/4] 导入自验：路网表总量 + 按类型抽样（查切换后的 road_edge 新表）..."
psql -c "SELECT count(*) AS edges, count(DISTINCT osm_way_id) AS ways, round(sum(ST_Length(geom::geography))) AS total_m FROM road_edge;"
psql -c "SELECT road_dataset_id, source_osm_sha256, edge_count, track_count, round(total_meters) AS total_m, importer, imported_at FROM road_dataset_metadata;"
psql -At -c "SELECT (SELECT count(*) FROM road_edge) = edge_count AND (SELECT count(*) FILTER (WHERE highway_type = 'track') FROM road_edge) = track_count AS metadata_matches_edges FROM road_dataset_metadata;"
psql -c "SELECT highway_type, road_level, count(*) FROM road_edge GROUP BY highway_type, road_level ORDER BY count(*) DESC LIMIT 8;"
echo "完成。可用 curl -s -X POST http://127.0.0.1:8085/match -H 'Content-Type: application/json' -d '{...}' 验证匹配（需 mapmatch-service 已启动）"
