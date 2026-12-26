package com.sportverify.mapmatch.service;

import com.sportverify.api.mapmatch.dto.MapMatchPointDTO;
import com.sportverify.api.mapmatch.dto.MapMatchRequestDTO;
import com.sportverify.api.mapmatch.dto.MapMatchResultDTO;
import com.sportverify.mapmatch.config.MatchProperties;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.InOrder;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyDouble;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.contains;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.atLeast;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * MapMatchService 路网身份读取单测：新元数据行、旧版导入覆盖新库后的过期元数据、旧表注释回退、
 * 旧 fixture 兼容与 62 位异常源哈希。
 * 匹配指标本身不因新增元数据读取而变化（候选边/几何计算路径原样）。
 */
class MapMatchServiceRoadDatasetTest {

    private static final String ACTUAL_ID =
            "sports-roadnet:v1:70adbed0a66dc9d8d5d8874ea7052b19253ca7bddb249b4412ca8755962dc5af";
    private static final String SOURCE_SHA =
            "6fb0f544fe1abae17079210f476905077465f1bb7c016e280c785572ebbb002f";
    private static final String ROAD =
            "LINESTRING(121.4737000 31.2200000,121.4737000 31.2400000)";
    private static final String OLD_ACTUAL_ID =
            "sports-roadnet:v1:14fda6a93d69f3fc125cf06880e1d329beb2c0d8d9f62054313d94d33a01a431";

    private JdbcTemplate jdbcTemplate;
    private MapMatchService service;

    @BeforeEach
    void setUp() {
        jdbcTemplate = mock(JdbcTemplate.class);
        service = new MapMatchService(jdbcTemplate, new MatchProperties());
    }

    private static MapMatchRequestDTO request(int count) {
        List<MapMatchPointDTO> points = new ArrayList<>();
        for (int i = 0; i < count; i++) {
            MapMatchPointDTO p = new MapMatchPointDTO();
            p.setSeq(i);
            p.setLat(31.2210 + i * 0.0010);
            p.setLng(121.4737);
            p.setTs(1_700_000_000_000L + i * 1000L);
            points.add(p);
        }
        MapMatchRequestDTO request = new MapMatchRequestDTO();
        request.setPoints(points);
        return request;
    }

    private void stubCandidates() {
        when(jdbcTemplate.queryForList(anyString(), eq(String.class),
                anyDouble(), anyDouble(), anyDouble(), anyDouble(), anyDouble()))
                .thenReturn(List.of(ROAD));
    }

    private void stubNoMetadataTable() {
        when(jdbcTemplate.queryForObject(contains("to_regclass('road_dataset_metadata')"), eq(String.class)))
                .thenReturn(null);
    }

    private void stubActualId(String actualId) {
        when(jdbcTemplate.queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class)))
                .thenReturn(actualId);
    }

    @Test
    void 新元数据行与实际边集一致_返回独立实际ID与源SHA_旧字段镜像实际ID() {
        when(jdbcTemplate.queryForObject(contains("to_regclass('road_dataset_metadata')"), eq(String.class)))
                .thenReturn("road_dataset_metadata");
        Map<String, Object> row = new HashMap<>();
        row.put("road_dataset_id", ACTUAL_ID);
        row.put("source_osm_sha256", SOURCE_SHA);
        when(jdbcTemplate.queryForList(contains("FROM road_dataset_metadata"))).thenReturn(List.of(row));
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:" + ACTUAL_ID);
        stubActualId(ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO result = service.match(request(10));

        assertThat(result.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
        assertThat(result.getSourceOsmSha256()).isEqualTo(SOURCE_SHA);
        assertThat(result.getRoadDatasetVersion()).isEqualTo(ACTUAL_ID);
        assertThat(result.getMatchedRatio()).isEqualTo(1.0);
        assertThat(result.getOffRoadRatio()).isZero();
        assertThat(result.getSampledPoints()).isEqualTo(10);
        verify(jdbcTemplate).queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class));
    }

    @Test
    void 旧库仅旧commentsha256_源哈希进source_实际ID从road_edge计算_旧字段保留旧值() {
        stubNoMetadataTable();
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:sha256:" + SOURCE_SHA);
        stubActualId(ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO result = service.match(request(10));

        assertThat(result.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
        assertThat(result.getRoadDatasetId()).startsWith("sports-roadnet:v1:");
        assertThat(result.getRoadDatasetId()).isNotEqualTo(SOURCE_SHA);
        assertThat(result.getSourceOsmSha256()).isEqualTo(SOURCE_SHA);
        assertThat(result.getRoadDatasetVersion()).isEqualTo("sha256:" + SOURCE_SHA);
        assertThat(result.getMatchedRatio()).isEqualTo(1.0);
    }

    @Test
    void 旧fixture的opaque注释_旧字段原样保留_实际ID仍不拿它冒充() {
        stubNoMetadataTable();
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:workflow-fixture-v1");
        stubActualId(ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO result = service.match(request(10));

        assertThat(result.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
        assertThat(result.getSourceOsmSha256()).isNull();
        assertThat(result.getRoadDatasetVersion()).isEqualTo("workflow-fixture-v1");
    }

    @Test
    void 新版导入后旧版导入保留metadata原样_过期元数据ID不冒充实际ID_源哈希取旧注释() {
        // 同一库先跑新版导入（metadata 留在候选 7,676 边 ID/源 SHA），
        // 再跑旧版导入（旧边集 7,621 边，road_edge 注释回写旧 sha256 格式；metadata 原样未动）。
        when(jdbcTemplate.queryForObject(contains("to_regclass('road_dataset_metadata')"), eq(String.class)))
                .thenReturn("road_dataset_metadata");
        Map<String, Object> row = new HashMap<>();
        row.put("road_dataset_id", ACTUAL_ID);
        row.put("source_osm_sha256", SOURCE_SHA);
        when(jdbcTemplate.queryForList(contains("FROM road_dataset_metadata"))).thenReturn(List.of(row));
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:sha256:" + SOURCE_SHA);
        stubActualId(OLD_ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO result = service.match(request(10));

        assertThat(result.getRoadDatasetId()).isEqualTo(OLD_ACTUAL_ID);
        assertThat(result.getRoadDatasetId()).isNotEqualTo(ACTUAL_ID);
        assertThat(result.getSourceOsmSha256()).isEqualTo(SOURCE_SHA);
        assertThat(result.getRoadDatasetVersion()).isEqualTo("sha256:" + SOURCE_SHA);
        verify(jdbcTemplate).queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class));
    }

    @Test
    void 旧版导入边集恰好一致_旧注释仍决定旧镜像_实际ID按live边集返回() {
        when(jdbcTemplate.queryForObject(contains("to_regclass('road_dataset_metadata')"), eq(String.class)))
                .thenReturn("road_dataset_metadata");
        Map<String, Object> row = new HashMap<>();
        row.put("road_dataset_id", ACTUAL_ID);
        row.put("source_osm_sha256", SOURCE_SHA);
        when(jdbcTemplate.queryForList(contains("FROM road_dataset_metadata"))).thenReturn(List.of(row));
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:sha256:" + SOURCE_SHA);
        stubActualId(ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO result = service.match(request(10));

        assertThat(result.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
        assertThat(result.getSourceOsmSha256()).isEqualTo(SOURCE_SHA);
        assertThat(result.getRoadDatasetVersion()).isEqualTo("sha256:" + SOURCE_SHA);
    }

    @Test
    void 元数据行源哈希只有62位_拒绝该行并回退_不把异常值暴露到API() {
        when(jdbcTemplate.queryForObject(contains("to_regclass('road_dataset_metadata')"), eq(String.class)))
                .thenReturn("road_dataset_metadata");
        Map<String, Object> row = new HashMap<>();
        row.put("road_dataset_id", ACTUAL_ID);
        row.put("source_osm_sha256", SOURCE_SHA.substring(0, 62));
        when(jdbcTemplate.queryForList(contains("FROM road_dataset_metadata"))).thenReturn(List.of(row));
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn(null);
        stubActualId(ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO result = service.match(request(10));

        assertThat(result.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
        assertThat(result.getSourceOsmSha256()).isNull();
        assertThat(result.getRoadDatasetVersion()).isEqualTo(ACTUAL_ID);
    }

    @Test
    void 新格式注释_无元数据行时仍以live边集摘要为准_不凭注释直接宣称实际ID() {
        when(jdbcTemplate.queryForObject(contains("to_regclass('road_dataset_metadata')"), eq(String.class)))
                .thenReturn("road_dataset_metadata");
        when(jdbcTemplate.queryForList(contains("FROM road_dataset_metadata"))).thenReturn(List.of());
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:" + ACTUAL_ID);
        stubActualId(OLD_ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO result = service.match(request(10));

        assertThat(result.getRoadDatasetId()).isEqualTo(OLD_ACTUAL_ID);
        assertThat(result.getSourceOsmSha256()).isNull();
        assertThat(result.getRoadDatasetVersion()).isEqualTo(OLD_ACTUAL_ID);
        verify(jdbcTemplate).queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class));
    }

    @Test
    void 元数据与实际摘要不一致且注释为新格式_返回实际ID且不借过期metadata猜source() {
        when(jdbcTemplate.queryForObject(contains("to_regclass('road_dataset_metadata')"), eq(String.class)))
                .thenReturn("road_dataset_metadata");
        Map<String, Object> row = new HashMap<>();
        row.put("road_dataset_id", ACTUAL_ID);
        row.put("source_osm_sha256", SOURCE_SHA);
        when(jdbcTemplate.queryForList(contains("FROM road_dataset_metadata"))).thenReturn(List.of(row));
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:" + ACTUAL_ID);
        stubActualId(OLD_ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO result = service.match(request(10));

        assertThat(result.getRoadDatasetId()).isEqualTo(OLD_ACTUAL_ID);
        assertThat(result.getSourceOsmSha256()).isNull();
        assertThat(result.getRoadDatasetVersion()).isEqualTo(OLD_ACTUAL_ID);
    }

    private static Map<String, Object> edgeStateRow(
            long relOid,
            long relFilenode,
            String relXmin,
            String commentXmin,
            String tableComment,
            boolean hasTrigger,
            String metadataRel,
            String guardRel,
            long tupIns,
            long tupUpd,
            long tupDel) {
        Map<String, Object> row = new HashMap<>();
        row.put("rel_oid", relOid);
        row.put("rel_filenode", relFilenode);
        row.put("rel_xmin", relXmin);
        row.put("comment_xmin", commentXmin);
        row.put("table_comment", tableComment);
        row.put("has_revision_trigger", hasTrigger);
        row.put("metadata_rel", metadataRel);
        row.put("guard_rel", guardRel);
        row.put("tup_ins", tupIns);
        row.put("tup_upd", tupUpd);
        row.put("tup_del", tupDel);
        row.put("stat_reset_time", "");
        return row;
    }

    private static Map<String, Object> metaStateRow(
            long metaOid, String metaXmin, String rowXmin, String datasetId, String sourceSha) {
        Map<String, Object> row = new HashMap<>();
        row.put("meta_oid", metaOid);
        row.put("meta_xmin", metaXmin);
        row.put("row_xmin", rowXmin);
        row.put("road_dataset_id", datasetId);
        row.put("source_osm_sha256", sourceSha);
        return row;
    }

    private void stubMetadata(String datasetId, String sourceSha) {
        when(jdbcTemplate.queryForObject(contains("to_regclass('road_dataset_metadata')"), eq(String.class)))
                .thenReturn("road_dataset_metadata");
        Map<String, Object> row = new HashMap<>();
        row.put("road_dataset_id", datasetId);
        row.put("source_osm_sha256", sourceSha);
        when(jdbcTemplate.queryForList(contains("SELECT road_dataset_id, source_osm_sha256 FROM road_dataset_metadata")))
                .thenReturn(List.of(row));
    }

    @Test
    void 同一路网状态重复匹配_命中缓存不重复执行全表摘要且不随外部写入失效() {
        when(jdbcTemplate.queryForList(contains("AS rel_oid")))
                .thenReturn(List.of(edgeStateRow(16400L, 16400L, "700", "700",
                        "sports-dataset:" + ACTUAL_ID, true, "road_dataset_metadata", "road_dataset_guard", 7676L, 0L, 0L)));
        when(jdbcTemplate.queryForObject(contains("FROM road_dataset_guard"), eq(Long.class)))
                .thenReturn(1L);
        when(jdbcTemplate.queryForList(contains("AS meta_oid")))
                .thenReturn(List.of(metaStateRow(16410L, "700", "700", ACTUAL_ID, SOURCE_SHA)));
        stubMetadata(ACTUAL_ID, SOURCE_SHA);
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:" + ACTUAL_ID);
        stubActualId(ACTUAL_ID);
        stubCandidates();

        for (int i = 0; i < 5; i++) {
            MapMatchResultDTO result = service.match(request(10));
            assertThat(result.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
            assertThat(result.getSourceOsmSha256()).isEqualTo(SOURCE_SHA);
        }

        verify(jdbcTemplate, times(5)).execute("LOCK TABLE road_edge IN ACCESS SHARE MODE");
        verify(jdbcTemplate, times(5)).queryForList(contains("AS rel_oid"));
        verify(jdbcTemplate, times(1)).queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class));
    }

    @Test
    void 匹配前先锁表再解析路网身份再预筛候选边_保证同请求跨块版本一致() {
        when(jdbcTemplate.queryForList(contains("AS rel_oid")))
                .thenReturn(List.of(edgeStateRow(16400L, 16400L, "700", "700",
                        "sports-dataset:" + ACTUAL_ID, true, null, "road_dataset_guard", 10L, 0L, 0L)));
        when(jdbcTemplate.queryForObject(contains("FROM road_dataset_guard"), eq(Long.class)))
                .thenReturn(1L);
        stubNoMetadataTable();
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:" + ACTUAL_ID);
        stubActualId(ACTUAL_ID);
        stubCandidates();

        service.match(request(120));

        InOrder order = inOrder(jdbcTemplate);
        order.verify(jdbcTemplate).execute("LOCK TABLE road_edge IN ACCESS SHARE MODE");
        order.verify(jdbcTemplate).queryForList(contains("AS rel_oid"));
        order.verify(jdbcTemplate).queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class));
        order.verify(jdbcTemplate, atLeast(3)).queryForList(contains("ST_MakeEnvelope"), eq(String.class),
                anyDouble(), anyDouble(), anyDouble(), anyDouble(), anyDouble());
    }

    @Test
    void 仅表注释或元数据行变化_立即失效并重算() {
        when(jdbcTemplate.queryForList(contains("AS rel_oid")))
                .thenReturn(
                        List.of(edgeStateRow(16400L, 16400L, "700", "700",
                                "sports-dataset:" + ACTUAL_ID, true, "road_dataset_metadata", "road_dataset_guard", 7676L, 0L, 0L)),
                        List.of(edgeStateRow(16400L, 16400L, "700", "701",
                                "sports-dataset:sha256:" + SOURCE_SHA, true, "road_dataset_metadata", "road_dataset_guard", 7676L, 0L, 0L)));
        when(jdbcTemplate.queryForObject(contains("FROM road_dataset_guard"), eq(Long.class)))
                .thenReturn(1L);
        when(jdbcTemplate.queryForList(contains("AS meta_oid")))
                .thenReturn(List.of(metaStateRow(16410L, "700", "700", ACTUAL_ID, SOURCE_SHA)));
        stubMetadata(ACTUAL_ID, SOURCE_SHA);
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:" + ACTUAL_ID, "sports-dataset:sha256:" + SOURCE_SHA);
        stubActualId(ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO first = service.match(request(10));
        MapMatchResultDTO second = service.match(request(10));

        assertThat(first.getRoadDatasetVersion()).isEqualTo(ACTUAL_ID);
        assertThat(second.getRoadDatasetVersion()).isEqualTo("sha256:" + SOURCE_SHA);
        verify(jdbcTemplate, times(2)).queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class));
    }

    @Test
    void 触发器守卫修订号推进_如改几何或直接增删_立即失效并重算最新实际ID() {
        when(jdbcTemplate.queryForList(contains("AS rel_oid")))
                .thenReturn(List.of(edgeStateRow(16400L, 16400L, "700", "700",
                        "sports-dataset:" + ACTUAL_ID, true, "road_dataset_metadata", "road_dataset_guard", 7676L, 0L, 0L)));
        when(jdbcTemplate.queryForObject(contains("FROM road_dataset_guard"), eq(Long.class)))
                .thenReturn(1L, 2L);
        when(jdbcTemplate.queryForList(contains("AS meta_oid")))
                .thenReturn(List.of(metaStateRow(16410L, "700", "700", ACTUAL_ID, SOURCE_SHA)));
        stubMetadata(ACTUAL_ID, SOURCE_SHA);
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:" + ACTUAL_ID);
        when(jdbcTemplate.queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class)))
                .thenReturn(ACTUAL_ID, OLD_ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO first = service.match(request(10));
        MapMatchResultDTO second = service.match(request(10));

        assertThat(first.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
        assertThat(second.getRoadDatasetId()).isEqualTo(OLD_ACTUAL_ID);
        assertThat(second.getSourceOsmSha256()).isNull();
        verify(jdbcTemplate, times(2)).queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class));
    }

    @Test
    void 无触发器旧库或旧换表后_单表统计推进仍立即失效缓存() {
        when(jdbcTemplate.queryForList(contains("AS rel_oid")))
                .thenReturn(
                        List.of(edgeStateRow(16400L, 16400L, "700", "700",
                                "sports-dataset:sha256:" + SOURCE_SHA, false, null, null, 7621L, 0L, 0L)),
                        List.of(edgeStateRow(16400L, 16400L, "700", "700",
                                "sports-dataset:sha256:" + SOURCE_SHA, false, null, null, 7621L, 1L, 0L)));
        stubNoMetadataTable();
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:sha256:" + SOURCE_SHA);
        when(jdbcTemplate.queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class)))
                .thenReturn(ACTUAL_ID, OLD_ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO first = service.match(request(10));
        MapMatchResultDTO second = service.match(request(10));

        assertThat(first.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
        assertThat(second.getRoadDatasetId()).isEqualTo(OLD_ACTUAL_ID);
        verify(jdbcTemplate, times(2)).queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class));
    }

    @Test
    void 连续两次换表回到相同OID_relXmin变化触发失效并重算() {
        when(jdbcTemplate.queryForList(contains("AS rel_oid")))
                .thenReturn(
                        List.of(edgeStateRow(16400L, 16400L, "700", "700",
                                "sports-dataset:" + ACTUAL_ID, false, null, null, 7676L, 0L, 0L)),
                        List.of(edgeStateRow(16400L, 16400L, "705", "705",
                                "sports-dataset:sha256:" + SOURCE_SHA, false, null, null, 7676L, 0L, 0L)));
        stubNoMetadataTable();
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:" + ACTUAL_ID, "sports-dataset:sha256:" + SOURCE_SHA);
        when(jdbcTemplate.queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class)))
                .thenReturn(ACTUAL_ID, OLD_ACTUAL_ID);
        stubCandidates();

        MapMatchResultDTO first = service.match(request(10));
        MapMatchResultDTO second = service.match(request(10));

        assertThat(first.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
        assertThat(second.getRoadDatasetId()).isEqualTo(OLD_ACTUAL_ID);
        assertThat(second.getRoadDatasetVersion()).isEqualTo("sha256:" + SOURCE_SHA);
        verify(jdbcTemplate, times(2)).queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class));
    }

    @Test
    void 预热加锁并填充缓存_后续同状态匹配零摘要扫描() {
        when(jdbcTemplate.queryForList(contains("AS rel_oid")))
                .thenReturn(List.of(edgeStateRow(16400L, 16400L, "700", "700",
                        "sports-dataset:" + ACTUAL_ID, true, null, "road_dataset_guard", 10L, 0L, 0L)));
        when(jdbcTemplate.queryForObject(contains("FROM road_dataset_guard"), eq(Long.class)))
                .thenReturn(1L);
        stubNoMetadataTable();
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:" + ACTUAL_ID);
        stubActualId(ACTUAL_ID);
        stubCandidates();

        service.warmUpRoadDataset();
        MapMatchResultDTO matched = service.match(request(10));

        assertThat(matched.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
        verify(jdbcTemplate, times(2)).execute("LOCK TABLE road_edge IN ACCESS SHARE MODE");
        verify(jdbcTemplate, times(1)).queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class));
    }

    @Test
    void 同状态并发冷启动_单飞合并只执行一次摘要SQL() throws Exception {
        when(jdbcTemplate.queryForList(contains("AS rel_oid")))
                .thenReturn(List.of(edgeStateRow(16400L, 16400L, "760", "760",
                        "sports-dataset:sha256:" + SOURCE_SHA, false, null, null, 7621L, 0L, 0L)));
        stubNoMetadataTable();
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:sha256:" + SOURCE_SHA);
        AtomicInteger digestCalls = new AtomicInteger();
        when(jdbcTemplate.queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class)))
                .thenAnswer(inv -> {
                    digestCalls.incrementAndGet();
                    Thread.sleep(50);
                    return ACTUAL_ID;
                });
        stubCandidates();

        int threads = 12;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch start = new CountDownLatch(1);
        try {
            List<Future<MapMatchResultDTO>> futures = new ArrayList<>();
            for (int i = 0; i < threads; i++) {
                futures.add(pool.submit(() -> {
                    ready.countDown();
                    start.await();
                    return service.match(request(10));
                }));
            }
            ready.await();
            start.countDown();
            for (Future<MapMatchResultDTO> f : futures) {
                assertThat(f.get().getRoadDatasetId()).isEqualTo(ACTUAL_ID);
            }
        } finally {
            pool.shutdownNow();
        }
        assertThat(digestCalls.get()).isEqualTo(1);
    }

    @Test
    void 摘要查询异常不污染缓存_下次请求正常重试恢复() {
        when(jdbcTemplate.queryForList(contains("AS rel_oid")))
                .thenReturn(List.of(edgeStateRow(16400L, 16400L, "770", "770",
                        "sports-dataset:sha256:" + SOURCE_SHA, false, null, null, 7621L, 0L, 0L)));
        stubNoMetadataTable();
        when(jdbcTemplate.queryForObject(contains("obj_description('road_edge'"), eq(String.class)))
                .thenReturn("sports-dataset:sha256:" + SOURCE_SHA);
        when(jdbcTemplate.queryForObject(contains("string_agg(osm_way_id::text"), eq(String.class)))
                .thenThrow(new RuntimeException("transient timeout"))
                .thenReturn(ACTUAL_ID);
        stubCandidates();

        assertThatThrownBy(() -> service.match(request(10)))
                .isInstanceOf(RuntimeException.class)
                .hasMessageContaining("transient timeout");

        MapMatchResultDTO recovered = service.match(request(10));
        assertThat(recovered.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
    }
}
