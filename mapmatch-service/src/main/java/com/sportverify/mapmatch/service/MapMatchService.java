package com.sportverify.mapmatch.service;

import com.sportverify.api.mapmatch.dto.MapMatchPointDTO;
import com.sportverify.api.mapmatch.dto.MapMatchRequestDTO;
import com.sportverify.api.mapmatch.dto.MapMatchResultDTO;
import com.sportverify.api.mapmatch.dto.TrackComparisonDTO;
import com.sportverify.mapmatch.config.MatchProperties;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;

/**
 * 道路拓扑匹配服务（最近边投影 + 偏离度计算，见 ADR-0006）。
 *
 * <p>算法两段式：</p>
 * <ol>
 *   <li><b>候选边预筛（SQL/PostGIS，按轨迹分块一次）</b>：取一块采样点的最小外接矩形
 *       {@code ST_MakeEnvelope}，按查询半径外扩后 {@code ST_DWithin(geom, 矩形, 半径)} 走
 *       GIST 索引，R-Tree 包围盒剪枝把全表 7 千+ 边裁到十数条候选；</li>
 *   <li><b>精确垂距（Java，块内逐点复用同一候选集）</b>：候选边 WKT 逐线段做点到线段投影
 *       （局部等距圆柱投影转米），取最小垂距为该点离路距离。</li>
 * </ol>
 * <p>为什么把预筛参照物从「单个点」放宽到「整块的外接矩形」：逐点预筛的 DB 往返次数 =
 * 采样点数（上界 {@code max-sampled-points}=200，且这段在 R5 同步关键路径上）；
 * 而按矩形预筛的结果依集合包含关系是逐点结果的<b>超集</b>——外接矩形包含块内任一点，
 * 故「点 → 矩形」的平面距离 ≤ 「点 → 任一点」；超集多出的边若垂距小于查询半径，
 * 则它本就落在该点的度数半径内、必属逐点结果，与「多出」矛盾。于是多出的边垂距必 ≥ 半径，
 * 被半径封顶的单调截断吞掉，<b>判定结果逐位不变</b>（形式化说明见 {@link #nearestEdgeIndex}）。
 * 采样点超过 {@code prefilter-chunk-points} 时按点序分块，往返数收敛为该阈值决定的常数上界。</p>
 * <p>为什么不用 PostGIS 直接算距离：垂距要的是「米」而路网存的是 WGS84 度，
 * ST_Distance(geography) 每点触发大地线计算且不好复用预筛结果；两段式把索引能力
 * 和简单可控的平面数学各自用在刀刃上，也便于单测覆盖几何精度。</p>
 * <p>HMM（隐马尔可夫）全局匹配是进阶项：最近边投影逐点独立吸附，在密集路网
 * 交叉口的吸附归属可能抖动，但对「离路比例」这一粗粒度判定指标足够，先跑通闭环
 * （提案既定决策，HMM 留作算法升级路径）。</p>
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class MapMatchService {
    /**
     * 事务起手在首次快照前锁住当前 {@code road_edge}（{@code LOCK TABLE} 为实用语句，不提前取事务快照）：
     * 若并发导入刚执行 {@code RENAME} 尚未提交，读请求先阻塞到提交后再解析新表 OID 并取
     * {@code REPEATABLE READ} 快照；持锁贯穿全事务，确保多块预筛与路网身份同属一版路网。
     */
    private static final String LOCK_ROAD_EDGE_SQL =
            "LOCK TABLE road_edge IN ACCESS SHARE MODE";

    private static final int TRIGGER_FORBIDDEN_MASK = 65;

    private static final int TRIGGER_ALL_EVENTS_MASK = 60;

    private static final String REVISION_TRIGGER_FUNCTION_NAME = "bump_road_dataset_revision";

    /**
     * O(1) 路网状态指纹（零全表扫描）：仅追踪 {@code road_edge} 的表 OID、relfilenode、
     * {@code pg_class.xmin}、表注释及其 {@code xmin}、语句级触发器/函数 OID 与 {@code xmin}、
     * 守卫行版本与元数据表/行状态；不受同库无关表（如 segment）或同实例其他数据库写入的影响，
     * 且不依赖延迟异步统计视图。
     */
    private static final String ROAD_EDGE_STATE_SQL =
            "SELECT c.oid::bigint AS rel_oid, "
                    + "pg_relation_filenode(c.oid)::bigint AS rel_filenode, "
                    + "c.xmin::text AS rel_xmin, "
                    + "COALESCE(d.xmin::text, '') AS comment_xmin, "
                    + "COALESCE(d.description, '') AS table_comment, "
                    + "COALESCE(t.oid::bigint, 0) AS trg_oid, "
                    + "COALESCE(t.xmin::text, '') AS trg_xmin, "
                    + "COALESCE(t.tgenabled::text, '') AS trg_enabled, "
                    + "COALESCE(t.tgtype, 0) AS trg_type, "
                    + "(t.oid IS NOT NULL AND t.tgqual IS NULL) AS trg_unconditional, "
                    + "COALESCE(p.oid::bigint, 0) AS fn_oid, "
                    + "COALESCE(p.xmin::text, '') AS fn_xmin, "
                    + "COALESCE(p.proname, '') AS fn_name, "
                    + "COALESCE(p.pronamespace = c.relnamespace, FALSE) AS fn_same_namespace, "
                    + "to_regclass('road_dataset_metadata')::text AS metadata_rel, "
                    + "to_regclass('road_dataset_guard')::text AS guard_rel "
                    + "FROM pg_class c "
                    + "LEFT JOIN pg_description d ON d.objoid = c.oid "
                    + "AND d.classoid = 'pg_class'::regclass AND d.objsubid = 0 "
                    + "LEFT JOIN pg_trigger t ON t.tgrelid = c.oid "
                    + "AND NOT t.tgisinternal AND t.tgname = 'road_edge_revision_trg' "
                    + "LEFT JOIN pg_proc p ON p.oid = t.tgfoid "
                    + "WHERE c.oid = 'road_edge'::regclass";

    /** MVCC 同步路网修订号与守卫行 xmin（仅当守卫表与有效触发器均在位时查询）。 */
    private static final String ROAD_DATASET_GUARD_SQL =
            "SELECT COUNT(*) AS guard_count, "
                    + "MAX(revision) AS guard_revision, "
                    + "COALESCE(MAX(xmin::text), '') AS guard_xmin "
                    + "FROM road_dataset_guard WHERE singleton";

    /** O(1) 元数据表状态指纹（表 OID/xmin 与单行 xmin/字段），仅在元数据表存在时查询。 */
    private static final String ROAD_DATASET_METADATA_STATE_SQL =
            "SELECT c.oid::bigint AS meta_oid, "
                    + "c.xmin::text AS meta_xmin, "
                    + "COALESCE(m.xmin::text, '') AS row_xmin, "
                    + "COALESCE(m.road_dataset_id, '') AS road_dataset_id, "
                    + "COALESCE(m.source_osm_sha256, '') AS source_osm_sha256 "
                    + "FROM pg_class c "
                    + "LEFT JOIN (SELECT xmin::text AS xmin, road_dataset_id, source_osm_sha256 "
                    + "FROM road_dataset_metadata LIMIT 1) m ON TRUE "
                    + "WHERE c.oid = 'road_dataset_metadata'::regclass";

    /** 跨版本并发窗口保留上限：兼容换表切换瞬间仍在进行的在途事务。 */
    private static final int MAX_CACHED_STATES = 8;

    /** 探测新元数据表是否存在：旧库没有该表时不能让 REPEATABLE_READ 只读事务因缺表而中止。 */
    private static final String ROAD_DATASET_METADATA_REGCLASS_SQL =
            "SELECT to_regclass('road_dataset_metadata')::text";

    /** 新元数据行（与 road_edge 同一事务/同一影子表原子切换，必须在同一快照内读取）。 */
    private static final String ROAD_DATASET_METADATA_SQL =
            "SELECT road_dataset_id, source_osm_sha256 FROM road_dataset_metadata LIMIT 1";

    /** 旧库的旧表注释（仅用于兼容回退）。 */
    private static final String ROAD_EDGE_COMMENT_SQL =
            "SELECT obj_description('road_edge'::regclass, 'pg_class')";

    /**
     * 实际路网 ID 始终从当前 live road_edge 边集按规范重算。
     * 与 scripts/mapmatch/import-road-network.sh 的摘要 SQL 同口径：全序键
     * (osm_way_id ASC, highway_type COLLATE "C" ASC, road_level ASC,
     * ST_AsText(geom) COLLATE "C" ASC)，每行 TSV（四个字段以 TAB 分隔），LF 连接且非空边集
     * 保留末尾 LF，UTF-8 SHA-256。旧版导入脚本只切换 road_edge 与旧格式表注释，不会更新
     * road_dataset_metadata，因此元数据行只能在 ID 与本次实际摘要相等时作为可信来源。
     */
    private static final String CANONICAL_ROAD_DATASET_ID_SQL =
            "SELECT 'sports-roadnet:v1:' || encode(sha256(convert_to("
                    + "COALESCE(string_agg(osm_way_id::text || E'\\t' || highway_type || E'\\t' || road_level::text "
                    + "|| E'\\t' || ST_AsText(geom), E'\\n' ORDER BY osm_way_id ASC, "
                    + "highway_type COLLATE \"C\" ASC, road_level ASC, ST_AsText(geom) COLLATE \"C\" ASC), '') "
                    + "|| CASE WHEN count(*) > 0 THEN E'\\n' ELSE '' END, 'UTF8')), 'hex') "
                    + "FROM road_edge";

    /** 纬度方向每度米数（WGS84 子午线弧长近似，全球变化 <0.5%，误差可忽略） */
    private static final double METERS_PER_DEG_LAT = 111_320.0;

    /**
     * ST_DWithin 半径的米转度系数：按 85,000 米/度折算（比实际经度向 ~95km/度、
     * 纬度向 ~111km/度都偏保守），预筛有意过覆盖——宁可多筛几条候选边，
     * 也不因半径换算误差漏掉真实最近边；精确性由 Java 侧垂距计算兜底
     */
    private static final double DEG_FACTOR = 85_000.0;

    /**
     * 候选边预筛 SQL（一块采样点一次）：块外接矩形 {@code ST_MakeEnvelope(?, ?, ?, ?, 4326)}
     * 与 geom 求距，包围盒扩展仍命中 idx_road_edge_geom（GIST）；
     * ST_AsText 回传 WKT，几何计算放 Java 侧（见类注释）。
     * 实参顺序：minLng、minLat、maxLng、maxLat、半径（度）。单点块的外接矩形退化，
     * ST_DWithin 按包围盒语义照常处理。
     */
    private static final String CANDIDATE_SQL =
            "SELECT ST_AsText(geom) FROM road_edge "
                    + "WHERE ST_DWithin(geom, ST_MakeEnvelope(?, ?, ?, ?, 4326), ?)";

    /** JDBC 模板（构造器注入）：只读候选边预筛查询 */
    private final JdbcTemplate jdbcTemplate;

    /** 匹配算法参数（Nacos 可配，见 {@link MatchProperties}） */
    private final MatchProperties props;

    /** 按路网状态指纹键控的路网身份单飞缓存（仅在路网自身/注释/元数据变化时失效）。 */
    private final Object roadDatasetCacheLock = new Object();

    private final Map<RoadDatasetStateKey, CompletableFuture<RoadDataset>> roadDatasetByState =
            new LinkedHashMap<>(16, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(
                        Map.Entry<RoadDatasetStateKey, CompletableFuture<RoadDataset>> eldest) {
                    return size() > MAX_CACHED_STATES;
                }
            };

    /**
     * 对轨迹做路网匹配并计算偏离指标。
     *
     * @param request 轨迹点（按时间升序；空轨迹返回全零指标，不报错——R5 侧按点数阈值自行跳过）
     * @return 偏离指标（matchedRatio / offRoadRatio / avgOffRoadDistance / maxOffRoadDistance /
     *         采样点数 / 原始点数）
     */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public MapMatchResultDTO match(MapMatchRequestDTO request) {
        List<MapMatchPointDTO> raw = request == null ? null : request.getPoints();
        if (raw == null || raw.isEmpty()) {
            log.warn("匹配请求无轨迹点，返回全零指标");
            return new MapMatchResultDTO(0, 0, 0, 0, 0, 0);
        }

        lockRoadEdge();
        RoadDataset dataset = resolveRoadDataset();
        List<MapMatchPointDTO> sampled = thin(raw, props.getMaxSampledPoints());

        // 轨迹级预筛 + 逐点垂距：按点序分块，每块一次 bbox 预筛取回候选边，块内各点在 Java 侧
        // 复用同一候选集算垂距。DB 往返数 = 分块数（≤ ceil(采样点 / 分块阈值)），与采样点数无关
        int matched = 0;
        int samplesWithNearbyRoad = 0;
        double sumDist = 0;
        double maxDist = 0;
        int chunkSize = Math.max(1, props.getPrefilterChunkPoints());
        for (int start = 0; start < sampled.size(); start += chunkSize) {
            List<MapMatchPointDTO> block = sampled.subList(start, Math.min(sampled.size(), start + chunkSize));
            List<String> candidateWkts = fetchCandidates(block);
            // E29：候选 WKT 进入点匹配前一次性解析为坐标数组（每边一次），块内各点复用，
            // 消除 O(点数×边数) 次重复 substring/split/parseDouble（告警不截断现状保留）
            double[][][] candidates = preparseCandidates(candidateWkts);
            for (MapMatchPointDTO p : block) {
                double dist = distanceToNearestRoad(p.getLat(), p.getLng(), candidates);
                sumDist += dist;
                maxDist = Math.max(maxDist, dist);
                if (dist < props.getSearchRadiusMeters()) {
                    samplesWithNearbyRoad++;
                }
                if (dist <= props.getSnapThresholdMeters()) {
                    matched++;
                }
            }
        }

        int n = sampled.size();
        MapMatchResultDTO result = new MapMatchResultDTO(
                (double) matched / n,
                (double) (n - matched) / n,
                sumDist / n,
                maxDist,
                n,
                raw.size(), samplesWithNearbyRoad, dataset.legacyVersion(),
                dataset.roadDatasetId(), dataset.sourceOsmSha256());
        log.info("匹配完成：total={}, sampled={}, matchedRatio={}, offRoadRatio={}, avgOffRoad={}m, maxOffRoad={}m",
                raw.size(), n, result.getMatchedRatio(), result.getOffRoadRatio(),
                String.format("%.1f", result.getAvgOffRoadDistance()), String.format("%.1f", result.getMaxOffRoadDistance()));
        return result;
    }

    /**
     * 解析后的路网身份（从同一 REPEATABLE_READ 快照读取，或旧库从当前 road_edge 计算）。
     *
     * @param roadDatasetId  live road_edge 实际边集摘要对应的路网 ID
     * @param sourceOsmSha256 原始 OSM XML 源文件 SHA-256（无可靠来源时可为空）
     * @param legacyVersion  旧 API 字段兼容镜像（旧版导入/旧库保留旧注释，新导入等于实际 ID）
     */
    private record RoadDataset(String roadDatasetId, String sourceOsmSha256, String legacyVersion) {
    }

    /**
     * 路网O(1)缓存守卫状态键：仅在触发器与同步守卫行均可信时构建，
     * 封装 road_edge、触发器/函数版本、守卫行版本与元数据/注释指纹。
     *
     * @param relOid          road_edge 表 OID
     * @param relFilenode     road_edge 物理文件节点号
     * @param relXmin         pg_class.xmin（捕获 RENAME 换表，含往返回原 OID）
     * @param commentXmin     pg_description.xmin
     * @param tableComment    road_edge 表注释文本
     * @param trgOid          road_edge_revision_trg 触发器 OID
     * @param trgXmin         pg_trigger.xmin（捕获重建或重新启用触发器）
     * @param fnOid           bump_road_dataset_revision 函数 OID
     * @param fnXmin          pg_proc.xmin（捕获函数体被替换后再恢复）
     * @param guardRevision   同步 MVCC 守卫修订号
     * @param guardXmin       road_dataset_guard 单行 xmin（捕获删插恢复守卫行）
     * @param metaOid         road_dataset_metadata 表 OID（缺表时为 0）
     * @param metaXmin        road_dataset_metadata pg_class.xmin
     * @param metaRowXmin     road_dataset_metadata 单行 xmin
     * @param metaDatasetId   road_dataset_metadata.road_dataset_id
     * @param metaSourceSha   road_dataset_metadata.source_osm_sha256
     */
    private record RoadDatasetStateKey(
            long relOid,
            long relFilenode,
            String relXmin,
            String commentXmin,
            String tableComment,
            long trgOid,
            String trgXmin,
            long fnOid,
            String fnXmin,
            long guardRevision,
            String guardXmin,
            long metaOid,
            String metaXmin,
            String metaRowXmin,
            String metaDatasetId,
            String metaSourceSha) {
    }

    /**
     * 启动后异步预热路网身份缓存，使首个匹配请求也无需承担全表摘要开销；
     * 若当前库无完整同步守卫（不可信），仅试算不污染缓存。
     */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public void warmUpRoadDataset() {
        lockRoadEdge();
        resolveRoadDataset();
    }

    private void lockRoadEdge() {
        jdbcTemplate.execute(LOCK_ROAD_EDGE_SQL);
    }

    /**
     * 读取当前路网身份：以 O(1) 路网专属状态指纹作缓存守卫，仅当同步触发器与守卫行均被
     * 验证可信时复用或写入 {@code roadDatasetByState}；不可信库或无状态桩时直接在当前
     * {@code REPEATABLE READ} 事务内重算，不复用也不污染缓存。
     */
    private RoadDataset resolveRoadDataset() {
        RoadDatasetStateKey stateKey = readRoadDatasetStateKey();
        if (stateKey == null) {
            // 纯 Mockito 单测未打桩状态查询，或当前库不具备可信同步守卫时退回事务内直算路径。
            return resolveRoadDatasetFromDb();
        }
        CompletableFuture<RoadDataset> existing;
        CompletableFuture<RoadDataset> owned = null;
        synchronized (roadDatasetCacheLock) {
            existing = roadDatasetByState.get(stateKey);
            if (existing == null) {
                owned = new CompletableFuture<>();
                roadDatasetByState.put(stateKey, owned);
            }
        }
        if (existing != null) {
            return awaitRoadDataset(existing);
        }
        try {
            RoadDataset resolved = resolveRoadDatasetFromDb();
            owned.complete(resolved);
            return resolved;
        } catch (RuntimeException ex) {
            synchronized (roadDatasetCacheLock) {
                roadDatasetByState.remove(stateKey, owned);
            }
            owned.completeExceptionally(ex);
            throw ex;
        }
    }

    private RoadDatasetStateKey readRoadDatasetStateKey() {
        List<Map<String, Object>> rows = jdbcTemplate.queryForList(ROAD_EDGE_STATE_SQL);
        if (rows == null || rows.isEmpty()) {
            return null;
        }
        Map<String, Object> edge = rows.get(0);
        String guardRel = asString(edge.get("guard_rel"));
        if (!isTrustedRevisionTrigger(edge) || guardRel == null || guardRel.isBlank()) {
            return null;
        }
        List<Map<String, Object>> guardRows = jdbcTemplate.queryForList(ROAD_DATASET_GUARD_SQL);
        if (guardRows == null || guardRows.size() != 1) {
            return null;
        }
        Map<String, Object> guard = guardRows.get(0);
        long guardCount = asLong(guard.get("guard_count"));
        Long guardRevision = asNullableLong(guard.get("guard_revision"));
        String guardXmin = nonNullString(guard.get("guard_xmin"));
        if (guardCount != 1L || guardRevision == null || guardXmin.isBlank()) {
            return null;
        }

        long metaOid = 0L;
        String metaXmin = "";
        String metaRowXmin = "";
        String metaDatasetId = "";
        String metaSourceSha = "";
        String metadataRel = asString(edge.get("metadata_rel"));
        if (metadataRel != null && !metadataRel.isBlank()) {
            List<Map<String, Object>> metaRows = jdbcTemplate.queryForList(ROAD_DATASET_METADATA_STATE_SQL);
            if (metaRows != null && !metaRows.isEmpty()) {
                Map<String, Object> meta = metaRows.get(0);
                metaOid = asLong(meta.get("meta_oid"));
                metaXmin = nonNullString(meta.get("meta_xmin"));
                metaRowXmin = nonNullString(meta.get("row_xmin"));
                metaDatasetId = nonNullString(meta.get("road_dataset_id"));
                metaSourceSha = nonNullString(meta.get("source_osm_sha256"));
            }
        }
        return new RoadDatasetStateKey(
                asLong(edge.get("rel_oid")),
                asLong(edge.get("rel_filenode")),
                nonNullString(edge.get("rel_xmin")),
                nonNullString(edge.get("comment_xmin")),
                nonNullString(edge.get("table_comment")),
                asLong(edge.get("trg_oid")),
                nonNullString(edge.get("trg_xmin")),
                asLong(edge.get("fn_oid")),
                nonNullString(edge.get("fn_xmin")),
                guardRevision,
                guardXmin,
                metaOid,
                metaXmin,
                metaRowXmin,
                metaDatasetId,
                metaSourceSha);
    }

    private static boolean isTrustedRevisionTrigger(Map<String, Object> edge) {
        long trgOid = asLong(edge.get("trg_oid"));
        String trgXmin = nonNullString(edge.get("trg_xmin"));
        String trgEnabled = nonNullString(edge.get("trg_enabled"));
        int trgType = asInt(edge.get("trg_type"));
        boolean trgUnconditional = asBoolean(edge.get("trg_unconditional"));
        long fnOid = asLong(edge.get("fn_oid"));
        String fnXmin = nonNullString(edge.get("fn_xmin"));
        String fnName = nonNullString(edge.get("fn_name"));
        boolean fnSameNamespace = asBoolean(edge.get("fn_same_namespace"));
        return trgOid > 0L
                && !trgXmin.isBlank()
                && ("O".equals(trgEnabled) || "A".equals(trgEnabled))
                && trgUnconditional
                && (trgType & TRIGGER_FORBIDDEN_MASK) == 0
                && (trgType & TRIGGER_ALL_EVENTS_MASK) == TRIGGER_ALL_EVENTS_MASK
                && fnOid > 0L
                && !fnXmin.isBlank()
                && REVISION_TRIGGER_FUNCTION_NAME.equals(fnName)
                && fnSameNamespace;
    }

    private static long asLong(Object value) {
        return value instanceof Number num ? num.longValue() : 0L;
    }

    private static int asInt(Object value) {
        return value instanceof Number num ? num.intValue() : 0;
    }

    private static Long asNullableLong(Object value) {
        return value instanceof Number num ? num.longValue() : null;
    }

    private static boolean asBoolean(Object value) {
        return value instanceof Boolean bool && bool;
    }

    private static String nonNullString(Object value) {
        return value == null ? "" : value.toString();
    }

    private static RoadDataset awaitRoadDataset(CompletableFuture<RoadDataset> future) {
        try {
            return future.get();
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("等待路网身份解析被中断", ex);
        } catch (ExecutionException ex) {
            Throwable cause = ex.getCause();
            if (cause instanceof RuntimeException runtime) {
                throw runtime;
            }
            throw new IllegalStateException("等待路网身份解析失败", cause);
        }
    }

    /**
     * 从同一 REPEATABLE_READ 快照内直算路网身份：以 live road_edge 实际摘要为权威。
     *
     * <p>新版导入会在同一事务原子切换 road_edge 与 road_dataset_metadata，并写
     * {@code sports-dataset:<实际ID>} 注释；旧版导入只原子切换 road_edge 并写旧格式
     * {@code sports-dataset:sha256:<源SHA>} 注释，road_dataset_metadata 保留上一次新版导入的
     * 旧行。故仅当元数据行形态合法、ID 等于本次实际边集摘要且表注释不是旧格式时才采用
     * 元数据；否则以实际摘要作为 roadDatasetId，并从当前表注释兼容读取 source 与旧字段镜像。
     * 绝不把旧注释里的源哈希或过期的 metadata ID 当作实际 ID。</p>
     */
    private RoadDataset resolveRoadDatasetFromDb() {
        String actualId = jdbcTemplate.queryForObject(CANONICAL_ROAD_DATASET_ID_SQL, String.class);
        String metadataTable = jdbcTemplate.queryForObject(ROAD_DATASET_METADATA_REGCLASS_SQL, String.class);
        RoadDatasetIdentity.Metadata metadata = null;
        if (metadataTable != null) {
            List<Map<String, Object>> rows = jdbcTemplate.queryForList(ROAD_DATASET_METADATA_SQL);
            if (rows != null && !rows.isEmpty()) {
                Map<String, Object> row = rows.get(0);
                metadata = RoadDatasetIdentity.parseMetadata(
                        asString(row.get("road_dataset_id")), asString(row.get("source_osm_sha256")));
                if (metadata == null) {
                    log.warn("road_dataset_metadata 行非法（ID/源 SHA 形态不符），回退表注释与 road_edge 实际摘要");
                }
            }
        }
        String comment = jdbcTemplate.queryForObject(ROAD_EDGE_COMMENT_SQL, String.class);
        RoadDatasetIdentity.ParsedComment parsed = RoadDatasetIdentity.parseComment(comment);
        // 旧版注释（sha256:<源SHA> 或 opaque fixture 标签）由旧版导入写在 road_edge 上，
        // 是“旧版导入晚于新版导入”的直接信号；opaque 标签和旧 sha 均不属于新格式显式 ID。
        boolean legacyComment = parsed.legacyPrefixed() && parsed.explicitRoadDatasetId() == null;
        if (metadata != null && metadata.roadDatasetId().equals(actualId) && !legacyComment) {
            // 新导入的旧字段兼容镜像 = 实际 ID（表注释同样写 sports-dataset:<实际 ID>）。
            return new RoadDataset(actualId, metadata.sourceOsmSha256(), actualId);
        }
        if (metadata != null && !metadata.roadDatasetId().equals(actualId)) {
            log.warn("road_dataset_metadata.road_dataset_id 与当前 live road_edge 实际摘要不一致"
                            + "（旧版导入未更新元数据），以实际摘要为准：metadata={}, actual={}",
                    metadata.roadDatasetId(), actualId);
        } else if (metadata != null && legacyComment) {
            log.warn("检测到旧版导入表注释，road_dataset_metadata 不随旧版导入更新，以实际摘要为准："
                            + "metadata={}, actual={}, legacyVersion={}",
                    metadata.roadDatasetId(), actualId, parsed.legacyVersion());
        }
        // 旧版导入/旧库：实际 ID 来自 live 边集；source 仅取旧 sha 注释；旧字段保留旧注释镜像。
        // 新格式注释没有源哈希，不凭过期 metadata 猜测当前 source。
        String legacyVersion = legacyComment ? parsed.legacyVersion() : actualId;
        return new RoadDataset(actualId, parsed.sourceOsmSha256(), legacyVersion);
    }

    private static String asString(Object value) {
        return value == null ? null : value.toString();
    }

    /** 纠偏计数最小位移（米）：吸附位移不超过该值视为 GPS 噪声，不计纠偏. */
    private static final double CORRECTION_MIN_METERS = 1.0;

    /** 偏离距离指标 1 位小数的舍入因子（round1 专用，消 MagicNumber）. */
    private static final double ROUND1_FACTOR = 10.0;

    /**
     * 对轨迹做智能纠偏对比并返回吸附点列与指标（TASK-274 轨迹纠偏对比回放）.
     *
     * <p>复用 {@link #match} 的抽稀与候选边预筛两段式，为每个采样点额外求最近垂足
     * 投影坐标：点到线段投影参数 t ∈ [0,1] 反算 WGS84 经纬度插值坐标，垂距 ≤
     * 吸附阈值的点采纳投影坐标（lat/lng 吸附至路网中线）、垂距 &gt;
     * {@link #CORRECTION_MIN_METERS} 记 1 次纠偏（亚米级吸附视为 GPS 噪声）；
     * 无候选边或垂距超阈值的点保持原经纬度不变。</p>
     *
     * @param request 轨迹点（按时间升序；空轨迹返回空点集与全零指标，不报错）
     * @return 吸附点列与纠偏对比指标
     */
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public TrackComparisonDTO compareTrack(final MapMatchRequestDTO request) {
        List<MapMatchPointDTO> raw =
                request == null ? null : request.getPoints();
        if (raw == null || raw.isEmpty()) {
            log.warn("纠偏对比请求无轨迹点，返回空点集与全零指标");
            return new TrackComparisonDTO(List.of(), 0, 0.0, 0.0, 0.0, 0.0, 0);
        }

        lockRoadEdge();
        List<MapMatchPointDTO> sampled = thin(raw, props.getMaxSampledPoints());
        List<MapMatchPointDTO> snapped = new ArrayList<>(sampled.size());
        int matched = 0;
        int corrected = 0;
        double sumDist = 0;
        double maxDist = 0;
        int chunkSize = Math.max(1, props.getPrefilterChunkPoints());
        for (int start = 0; start < sampled.size(); start += chunkSize) {
            List<MapMatchPointDTO> block = sampled.subList(
                    start, Math.min(sampled.size(), start + chunkSize));
            double[][][] candidates =
                    preparseCandidates(fetchCandidates(block));
            for (MapMatchPointDTO p : block) {
                double[] proj = nearestProjection(p.getLat(), p.getLng(),
                        candidates, props.getSearchRadiusMeters());
                double dist = proj == null
                        ? props.getSearchRadiusMeters() : proj[0];
                sumDist += dist;
                maxDist = Math.max(maxDist, dist);
                MapMatchPointDTO out = copyPoint(p);
                if (proj != null && dist <= props.getSnapThresholdMeters()) {
                    matched++;
                    out.setLat(proj[1]);
                    out.setLng(proj[2]);
                    if (dist > CORRECTION_MIN_METERS) {
                        corrected++;
                    }
                }
                snapped.add(out);
            }
        }

        int n = sampled.size();
        TrackComparisonDTO result = new TrackComparisonDTO(snapped, corrected,
                (double) matched / n, (double) (n - matched) / n,
                round1(sumDist / n), round1(maxDist), n);
        log.info("纠偏对比完成：total={}, sampled={}, corrected={}, "
                        + "matchedRatio={}, avgOffRoad={}m, maxOffRoad={}m",
                raw.size(), n, corrected, result.getMatchedRatio(),
                String.format("%.1f", result.getAvgOffRoadDistance()),
                String.format("%.1f", result.getMaxOffRoadDistance()));
        return result;
    }

    /**
     * 单点到候选边集合的最近垂足投影，返回 {垂距(米), 垂足lat, 垂足lng} 三元组.
     * 无候选边或全部垂距 ≥ capMeters 时返回 null。初值取 capMeters 且只在
     * d &lt; best 时收敛（单调截断），语义与 {@link #nearestEdgeIndex} 一致。
     *
     * <p>垂足换算沿用局部等距圆柱投影（以原始点为参考点，与
     * {@link #pointToCoordsMeters} 同帧同系数）：局部平面垂足 (fx, fy)
     * 按每度米数反算回 WGS84 经纬度，构成吸附中线坐标。</p>
     *
     * @param lat 原始点纬度
     * @param lng 原始点经度
     * @param coords 预解析候选边坐标数组（见 {@link #preparseCandidates}）
     * @param capMeters 垂距上限（查询半径，米）
     * @return {垂距, 垂足lat, 垂足lng}；无有效投影时 null
     */
    static double[] nearestProjection(
            final double lat, final double lng,
            final double[][][] coords, final double capMeters) {
        final double metersPerDegLng =
                METERS_PER_DEG_LAT * Math.cos(Math.toRadians(lat));
        double best = capMeters;
        double bestLat = 0;
        double bestLng = 0;
        boolean found = false;
        for (final double[][] edge : coords) {
            double[] prev = null;
            for (final double[] vertex : edge) {
                // 局部等距圆柱投影（与 pointToCoordsMeters 同帧）：经纬度差转米
                final double[] cur = {
                        (vertex[0] - lng) * metersPerDegLng,
                        (vertex[1] - lat) * METERS_PER_DEG_LAT};
                if (prev != null) {
                    final double[] foot = pointToSegmentFoot(
                            cur[0], cur[1], prev[0], prev[1]);
                    if (foot[0] < best) {
                        best = foot[0];
                        bestLat = lat + foot[2] / METERS_PER_DEG_LAT;
                        bestLng = lng + foot[1] / metersPerDegLng;
                        found = true;
                    }
                }
                prev = cur;
            }
        }
        return found ? new double[] {best, bestLat, bestLng} : null;
    }

    /**
     * 点(0,0) 到线段(prev→cur) 的最近点（米，局部平面坐标系内），
     * 返回 {垂距, 垂足x, 垂足y} 三元组.
     * 垂足落在线段外时钳制到端点（t ∈ [0,1]）；垂距分量与
     * {@link #pointToSegmentMeters} 同公式（输出逐位一致）。
     *
     * @param cx 线段右端点局部 x（米）
     * @param cy 线段右端点局部 y（米）
     * @param ax 线段左端点局部 x（米）
     * @param ay 线段左端点局部 y（米）
     * @return {垂距, 垂足x, 垂足y}
     */
    private static double[] pointToSegmentFoot(
            final double cx, final double cy,
            final double ax, final double ay) {
        final double dx = cx - ax;
        final double dy = cy - ay;
        final double lenSq = dx * dx + dy * dy;
        if (lenSq == 0) {                    // 线段退化为点
            return new double[] {Math.hypot(ax, ay), ax, ay};
        }
        // t∈[0,1] 为垂足在线段上的投影参数，clamp 到端点
        final double t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
        final double fx = ax + t * dx;
        final double fy = ay + t * dy;
        return new double[] {Math.hypot(fx, fy), fx, fy};
    }

    /**
     * 点位浅拷贝，seq/ts 原样保留，lat/lng 由调用方按吸附结果覆写.
     *
     * @param p 原始采样点
     * @return 新点位对象（不共享引用）
     */
    private static MapMatchPointDTO copyPoint(final MapMatchPointDTO p) {
        MapMatchPointDTO c = new MapMatchPointDTO();
        c.setSeq(p.getSeq());
        c.setLat(p.getLat());
        c.setLng(p.getLng());
        c.setTs(p.getTs());
        return c;
    }

    /**
     * 偏离距离指标保留 1 位小数（HALF_UP；输入非负，舍入方向确定）.
     *
     * @param v 待舍入的非负距离（米）
     * @return 保留 1 位小数后的值
     */
    private static double round1(final double v) {
        return Math.round(v * ROUND1_FACTOR) / ROUND1_FACTOR;
    }

    /**
     * 均匀抽稀：等间隔保留 effectiveMax 个点（首尾必保留）。
     * 均匀抽样保持轨迹空间分布不失真——离路比例是占比指标，抽稀后仍无偏。
     * <p>E17-③ 下界防御：{@code effectiveMax = Math.max(2, max)}——maxSampledPoints 配 0/1 时
     * 不再退化为空列表（循环不执行 → n=0 → 0/0 NaN fail-open）或 {@code max-1=0} 除零
     * ArithmeticException，按至少首尾 2 点采样；正常 ≥2 配置行为逐位不变（effectiveMax==max，
     * 既有采样序列不变）。</p>
     */
    static <T> List<T> thin(List<T> points, int max) {
        int effectiveMax = Math.max(2, max);
        if (points.size() <= effectiveMax) {
            return points;
        }
        List<T> out = new ArrayList<>(effectiveMax);
        for (int i = 0; i < effectiveMax; i++) {
            out.add(points.get(i * (points.size() - 1) / (effectiveMax - 1)));
        }
        return out;
    }

    /**
     * 一块采样点的候选边（**一次或多次** DB 往返）：块外接矩形按查询半径外扩后 ST_DWithin 预筛，
     * 返回候选边 WKT 供块内各点在 Java 侧精算（见类注释）。
     *
     * <p>D6 自适应防护：块外接矩形对角线米距（沿用 {@link #DEG_FACTOR} 换算）超
     * {@code maxQuerySpanMeters} 且块内 &gt;1 点 → 沿点序中点二分递归，子块独立预筛后并集。
     * 块 bbox ⊇ 子块 bbox，故子块结果并集 ⊇ 原块结果，逐点判定结果逐位不变（见
     * {@link #nearestEdgeIndex} 超集论证）；防马拉松等长轨迹单块（默认 50 点）外接矩形
     * 覆盖整条走廊，把 ST_DWithin 候选边巨量全拉进 JVM。</p>
     */
    private List<String> fetchCandidates(List<MapMatchPointDTO> block) {
        // E29：集合容器由 List 改 LinkedHashSet——子块空间重叠区同边 WKT 去重（保序），
        // 既消除候选集重复（同边在同一 block 内不再被多次精算），也保证块级候选集仍为各点
        // 逐点候选集的超集（去重不改变合法性）；最终以不可变列表返回
        LinkedHashSet<String> acc = new LinkedHashSet<>();
        collectCandidates(block, acc);
        if (acc.size() > props.getMaxCandidateEdges()) {
            // 仅告警观测，严禁 LIMIT 截断（截断丢真近邻边 → 假离路 → R5 误判）；
            // E29：判据由单叶 candidates.size() 改累计去重后总量（告警不截断现状保留）
            log.warn("候选边数超上限（仅告警不截断，防丢真近邻边）：累计候选边数={}, 上限={}",
                    acc.size(), props.getMaxCandidateEdges());
        }
        return List.copyOf(acc);
    }

    /** 自适应分块递归：块跨度超阈值即中点二分，叶子块执行一次 bbox 预筛并累加候选边。 */
    private void collectCandidates(List<MapMatchPointDTO> block, LinkedHashSet<String> acc) {
        double minLat = Double.MAX_VALUE;
        double maxLat = -Double.MAX_VALUE;
        double minLng = Double.MAX_VALUE;
        double maxLng = -Double.MAX_VALUE;
        for (MapMatchPointDTO p : block) {
            minLat = Math.min(minLat, p.getLat());
            maxLat = Math.max(maxLat, p.getLat());
            minLng = Math.min(minLng, p.getLng());
            maxLng = Math.max(maxLng, p.getLng());
        }
        if (block.size() > 1
                && diagonalSpanMeters(minLat, minLng, maxLat, maxLng) > props.getMaxQuerySpanMeters()) {
            // 跨度超限：沿点序中点二分（子块 bbox ⊇ 原块内各点），递归至叶子块
            int mid = block.size() / 2;
            collectCandidates(block.subList(0, mid), acc);
            collectCandidates(block.subList(mid, block.size()), acc);
            return;
        }
        double radiusDeg = props.getSearchRadiusMeters() / DEG_FACTOR;
        List<String> candidates = jdbcTemplate.queryForList(CANDIDATE_SQL, String.class,
                minLng, minLat, maxLng, maxLat, radiusDeg);
        if (candidates != null) {
            acc.addAll(candidates);
        }
    }

    /** 块外接矩形对角线米距（米）：经纬度跨度均沿用 {@link #DEG_FACTOR} 折算后取欧氏对角长。 */
    private static double diagonalSpanMeters(double minLat, double minLng, double maxLat, double maxLng) {
        double latSpanMeters = (maxLat - minLat) * DEG_FACTOR;
        double lngSpanMeters = (maxLng - minLng) * DEG_FACTOR;
        return Math.hypot(latSpanMeters, lngSpanMeters);
    }

    /**
     * 单点到候选边集合的最近垂距（米）：半径封顶 + 单调截断，语义与旧逐点 SQL 查询一致。
     * 无候选边（或候选边全部超半径）时按查询半径封顶返回（记为离路，指标有界）。
     * E29：入参为预解析坐标数组（见 {@link #preparseCandidates}），距离计算复用解析结果。
     */
    private double distanceToNearestRoad(double lat, double lng, double[][][] candidates) {
        double cap = props.getSearchRadiusMeters();
        int best = nearestEdgeIndex(lat, lng, candidates, cap);
        return best < 0 ? cap : pointToCoordsMeters(lat, lng, candidates[best]);
    }

    /**
     * 候选边中与给定点垂距最小者的下标；无候选边或全部 ≥ capMeters 时返回 -1。
     *
     * <p>这里承载「超半径候选不改变结果」的语义不变性：初值取 {@code capMeters} 且只在
     * {@code d < best} 时收敛（单调截断），故任何垂距 ≥ cap 的候选边都不可能被选中。
     * 轨迹级预筛返回的是逐点预筛结果的<b>超集</b>（块外接矩形 ⊇ 块内任一点，故块级
     * 候选集 ⊇ 逐点候选集），且超集里多出的边若垂距 < cap，则其度数距离
     * {@code d / 85,000 < cap / 85,000 = 半径(度)}（DEG_FACTOR 取值小于实际每度米数，
     * 故这是保守下界），说明它本就落在该点的度数半径内、必属逐点结果——与「多出」矛盾。
     * 于是多出的边垂距必 ≥ cap，被截断吞掉，两实现输出逐位一致。</p>
     *
     * <p>E29：本匹配循环对预解析坐标数组逐点计算（每边解析仅一次，见
     * {@link #preparseCandidates}）；{@link #nearestEdgeIndex(double, double, List, double)}
     * 为既有直调形态（测试/兼容入口），内部先整体解析再委托本方法，输出逐位一致。</p>
     */
    private static int nearestEdgeIndex(double lat, double lng, double[][][] coords, double capMeters) {
        int best = -1;
        double bestDist = capMeters;
        for (int i = 0; i < coords.length; i++) {
            double d = pointToCoordsMeters(lat, lng, coords[i]);
            if (d < bestDist) {
                bestDist = d;
                best = i;
            }
        }
        return best;
    }

    /** 既有直调形态（测试/兼容）：入参为 WKT，内部整体预解析后委托坐标数组版本，行为逐位一致。 */
    static int nearestEdgeIndex(double lat, double lng, List<String> wkts, double capMeters) {
        return nearestEdgeIndex(lat, lng, preparseCandidates(wkts), capMeters);
    }

    /** E29：把候选 WKT 一次性解析为坐标数组（每边一次），供块内各点复用。 */
    private static double[][][] preparseCandidates(List<String> wkts) {
        double[][][] parsed = new double[wkts.size()][][];
        for (int i = 0; i < wkts.size(); i++) {
            parsed[i] = parseWkt(wkts.get(i));
        }
        return parsed;
    }

    /** WKT 解析：把 LINESTRING 拆成逐点经纬度坐标数组（lng/lat），仅文本解析，不含投影。 */
    private static double[][] parseWkt(String wkt) {
        // WKT 形如 LINESTRING(lng lat,lng lat,...)，截掉头尾后按逗号分段
        String body = wkt.substring(wkt.indexOf('(') + 1, wkt.lastIndexOf(')'));
        String[] pts = body.split(",");
        double[][] coords = new double[pts.length][2];
        for (int i = 0; i < pts.length; i++) {
            String[] c = pts[i].trim().split("\\s+");
            coords[i][0] = Double.parseDouble(c[0]); // lng
            coords[i][1] = Double.parseDouble(c[1]); // lat
        }
        return coords;
    }

    /** 点到 LINESTRING 的最小垂距（米）：逐线段投影取最小（解析一次后复用坐标数组） */
    static double pointToLineStringMeters(double lat, double lng, String wkt) {
        return pointToCoordsMeters(lat, lng, parseWkt(wkt));
    }

    /** 点到预解析坐标数组的最小垂距（米）：复用同一次解析结果，逐线段投影取最小 */
    private static double pointToCoordsMeters(double lat, double lng, double[][] coords) {
        double metersPerDegLng = METERS_PER_DEG_LAT * Math.cos(Math.toRadians(lat));
        double best = Double.MAX_VALUE;
        double[] prev = null;
        for (int i = 0; i < coords.length; i++) {
            // 局部等距圆柱投影：以当前点为原点把经纬度差转成米，小范围（几百米半径）误差厘米级
            double[] cur = {(coords[i][0] - lng) * metersPerDegLng,
                    (coords[i][1] - lat) * METERS_PER_DEG_LAT};
            if (prev != null) {
                best = Math.min(best, pointToSegmentMeters(cur[0], cur[1], prev[0], prev[1]));
            }
            prev = cur;
        }
        return best;
    }

    /** 点(0,0) 到线段(prev→cur) 的垂距（米，局部平面坐标系内）：垂足落在线段外时取端点距 */
    private static double pointToSegmentMeters(double cx, double cy, double ax, double ay) {
        double dx = cx - ax;
        double dy = cy - ay;
        double lenSq = dx * dx + dy * dy;
        if (lenSq == 0) {                    // 线段退化为点
            return Math.hypot(ax, ay);
        }
        // t∈[0,1] 为垂足在线段上的投影参数，clamp 到端点
        double t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
        return Math.hypot(ax + t * dx, ay + t * dy);
    }
}
