package com.sportverify.mapmatch.service;

import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * 路网身份规范化/解析单测（纯 JVM，不连 PostGIS）：
 * 边集摘要不看插入顺序/代理主键；同 osm_way_id 多条不同边稳定区分；源 SHA 形态校验；
 * 旧表注释与新元数据行解析。
 */
class RoadDatasetIdentityTest {

    private static final String SOURCE =
            "6fb0f544fe1abae17079210f476905077465f1bb7c016e280c785572ebbb002f";
    private static final String DIGEST =
            "70adbed0a66dc9d8d5d8874ea7052b19253ca7bddb249b4412ca8755962dc5af";
    private static final String ROAD_DATASET_ID = "sports-roadnet:v1:" + DIGEST;

    private static RoadDatasetIdentity.Edge edge(long wayId, String type, int level, String wkt) {
        return new RoadDatasetIdentity.Edge(wayId, type, level, wkt);
    }

    @Test
    void 同一边集不同插入顺序_digest与规范TSV相同() {
        RoadDatasetIdentity.Edge a = edge(1L, "residential", 4, "LINESTRING(10 10,11 11)");
        RoadDatasetIdentity.Edge b = edge(2L, "primary", 2, "LINESTRING(20 20,21 21)");
        RoadDatasetIdentity.Edge c = edge(3L, "secondary", 3, "LINESTRING(30 30,31 31)");
        List<RoadDatasetIdentity.Edge> forward = new ArrayList<>(List.of(a, b, c));
        List<RoadDatasetIdentity.Edge> shuffled = new ArrayList<>(List.of(c, a, b));
        Collections.reverse(forward);

        String expectedTsv = "1\tresidential\t4\tLINESTRING(10 10,11 11)\n"
                + "2\tprimary\t2\tLINESTRING(20 20,21 21)\n"
                + "3\tsecondary\t3\tLINESTRING(30 30,31 31)\n";
        assertThat(RoadDatasetIdentity.canonicalTsv(forward)).isEqualTo(expectedTsv);
        assertThat(RoadDatasetIdentity.canonicalTsv(shuffled)).isEqualTo(expectedTsv);
        assertThat(RoadDatasetIdentity.edgeSetDigest(forward)).hasSize(64);
        assertThat(RoadDatasetIdentity.edgeSetDigest(forward))
                .isEqualTo(RoadDatasetIdentity.edgeSetDigest(shuffled));
        assertThat(RoadDatasetIdentity.roadDatasetId(forward)).isEqualTo("sports-roadnet:v1:"
                + RoadDatasetIdentity.edgeSetDigest(shuffled));
    }

    @Test
    void 同osmWayId两条不同边_顺序交换摘要相同且能与单边区分() {
        RoadDatasetIdentity.Edge first = edge(42L, "secondary", 3, "LINESTRING(10 10,11 11)");
        RoadDatasetIdentity.Edge second = edge(42L, "secondary", 3, "LINESTRING(12 12,13 13)");
        List<RoadDatasetIdentity.Edge> forward = List.of(first, second);
        List<RoadDatasetIdentity.Edge> reversed = List.of(second, first);

        assertThat(RoadDatasetIdentity.canonicalTsv(forward)).isEqualTo(
                "42\tsecondary\t3\tLINESTRING(10 10,11 11)\n"
                        + "42\tsecondary\t3\tLINESTRING(12 12,13 13)\n");
        assertThat(RoadDatasetIdentity.canonicalTsv(reversed)).isEqualTo(RoadDatasetIdentity.canonicalTsv(forward));
        String digest = RoadDatasetIdentity.edgeSetDigest(forward);
        assertThat(RoadDatasetIdentity.edgeSetDigest(reversed)).isEqualTo(digest);
        assertThat(digest).isNotEqualTo(RoadDatasetIdentity.edgeSetDigest(List.of(first)));
        assertThat(digest).isNotEqualTo(RoadDatasetIdentity.edgeSetDigest(List.of(second)));
        assertThat(RoadDatasetIdentity.edgeSetDigest(forward))
                .isNotEqualTo(RoadDatasetIdentity.edgeSetDigest(List.of(first, thirdDifferent(second))));
    }

    private static RoadDatasetIdentity.Edge thirdDifferent(RoadDatasetIdentity.Edge e) {
        return edge(e.osmWayId(), e.highwayType(), e.roadLevel(), "LINESTRING(12 12,14 14)");
    }

    @Test
    void 规范化文本按COLLATEC全序键排序且空集为空串() {
        // highway_type 同为小写白名单值也按 UTF-8 字节序；geom 作为最后一级键可区分同 way 同类型的几条边。
        RoadDatasetIdentity.Edge z = edge(7L, "track", 5, "LINESTRING(1 1,2 2)");
        RoadDatasetIdentity.Edge a = edge(7L, "cycleway", 5, "LINESTRING(1 1,3 3)");
        RoadDatasetIdentity.Edge a2 = edge(7L, "cycleway", 5, "LINESTRING(1 1,2 2)");
        assertThat(RoadDatasetIdentity.canonicalTsv(List.of(z, a, a2))).isEqualTo(
                "7\tcycleway\t5\tLINESTRING(1 1,2 2)\n"
                        + "7\tcycleway\t5\tLINESTRING(1 1,3 3)\n"
                        + "7\ttrack\t5\tLINESTRING(1 1,2 2)\n");
        assertThat(RoadDatasetIdentity.canonicalTsv(List.of())).isEmpty();
        assertThat(RoadDatasetIdentity.edgeSetDigest(List.of()))
                .isEqualTo("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assertThat(RoadDatasetIdentity.roadDatasetId(List.of()))
                .isEqualTo("sports-roadnet:v1:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    }

    @Test
    void 源哈希只接受64位小写hex_62位等异常返回null() {
        assertThat(RoadDatasetIdentity.normalizeSourceOsmSha256(SOURCE)).isEqualTo(SOURCE);
        assertThat(RoadDatasetIdentity.normalizeSourceOsmSha256(" sha256:" + SOURCE + " ")).isEqualTo(SOURCE);
        assertThat(RoadDatasetIdentity.normalizeSourceOsmSha256(SOURCE.substring(0, 62))).isNull();
        assertThat(RoadDatasetIdentity.normalizeSourceOsmSha256(SOURCE + "00")).isNull();
        assertThat(RoadDatasetIdentity.normalizeSourceOsmSha256(SOURCE.toUpperCase())).isNull();
        assertThat(RoadDatasetIdentity.normalizeSourceOsmSha256("sha256:" + SOURCE.substring(0, 62))).isNull();
        assertThat(RoadDatasetIdentity.normalizeSourceOsmSha256("sha256:")).isNull();
        assertThat(RoadDatasetIdentity.normalizeSourceOsmSha256(null)).isNull();
    }

    @Test
    void 新元数据解析_非法ID或异常源哈希拒绝() {
        RoadDatasetIdentity.Metadata metadata = RoadDatasetIdentity.parseMetadata(ROAD_DATASET_ID, SOURCE);
        assertThat(metadata).isNotNull();
        assertThat(metadata.roadDatasetId()).isEqualTo(ROAD_DATASET_ID);
        assertThat(metadata.sourceOsmSha256()).isEqualTo(SOURCE);
        assertThat(RoadDatasetIdentity.parseMetadata(ROAD_DATASET_ID, "sha256:" + SOURCE).sourceOsmSha256())
                .isEqualTo(SOURCE);

        assertThat(RoadDatasetIdentity.parseMetadata(ROAD_DATASET_ID, SOURCE.substring(0, 62))).isNull();
        assertThat(RoadDatasetIdentity.parseMetadata("sports-roadnet:v1:" + SOURCE.substring(0, 62), SOURCE)).isNull();
        assertThat(RoadDatasetIdentity.parseMetadata("sha256:" + SOURCE, SOURCE)).isNull();
        assertThat(RoadDatasetIdentity.parseMetadata(null, SOURCE)).isNull();
        assertThat(RoadDatasetIdentity.isRoadDatasetId(ROAD_DATASET_ID)).isTrue();
        assertThat(RoadDatasetIdentity.isRoadDatasetId("sports-roadnet:v1:" + DIGEST.toUpperCase())).isFalse();
    }

    @Test
    void 旧comment解析_源哈希只进source_实际ID需另算() {
        RoadDatasetIdentity.ParsedComment legacy =
                RoadDatasetIdentity.parseComment("sports-dataset:sha256:" + SOURCE);
        assertThat(legacy.legacyPrefixed()).isTrue();
        assertThat(legacy.legacyVersion()).isEqualTo("sha256:" + SOURCE);
        assertThat(legacy.sourceOsmSha256()).isEqualTo(SOURCE);
        assertThat(legacy.explicitRoadDatasetId()).isNull();

        RoadDatasetIdentity.ParsedComment broken =
                RoadDatasetIdentity.parseComment("sports-dataset:sha256:" + SOURCE.substring(0, 62));
        assertThat(broken.legacyPrefixed()).isTrue();
        assertThat(broken.legacyVersion()).isEqualTo("sha256:" + SOURCE.substring(0, 62));
        assertThat(broken.sourceOsmSha256()).isNull();
        assertThat(broken.explicitRoadDatasetId()).isNull();

        RoadDatasetIdentity.ParsedComment opaque =
                RoadDatasetIdentity.parseComment("sports-dataset:workflow-fixture-v1");
        assertThat(opaque.legacyPrefixed()).isTrue();
        assertThat(opaque.legacyVersion()).isEqualTo("workflow-fixture-v1");
        assertThat(opaque.sourceOsmSha256()).isNull();
        assertThat(opaque.explicitRoadDatasetId()).isNull();
    }

    @Test
    void 新格式comment与裸实际ID_显式给出实际ID() {
        RoadDatasetIdentity.ParsedComment prefixed =
                RoadDatasetIdentity.parseComment("sports-dataset:" + ROAD_DATASET_ID);
        assertThat(prefixed.legacyPrefixed()).isTrue();
        assertThat(prefixed.legacyVersion()).isEqualTo(ROAD_DATASET_ID);
        assertThat(prefixed.explicitRoadDatasetId()).isEqualTo(ROAD_DATASET_ID);
        assertThat(prefixed.sourceOsmSha256()).isNull();

        RoadDatasetIdentity.ParsedComment bare = RoadDatasetIdentity.parseComment(ROAD_DATASET_ID);
        assertThat(bare.legacyPrefixed()).isFalse();
        assertThat(bare.legacyVersion()).isEqualTo(ROAD_DATASET_ID);
        assertThat(bare.explicitRoadDatasetId()).isEqualTo(ROAD_DATASET_ID);

        assertThat(RoadDatasetIdentity.parseComment(null).explicitRoadDatasetId()).isNull();
        assertThat(RoadDatasetIdentity.parseComment("  ").legacyVersion()).isNull();
        assertThat(RoadDatasetIdentity.parseComment("some-other-comment").legacyVersion()).isNull();
        assertThat(RoadDatasetIdentity.parseComment("some-other-comment").legacyPrefixed()).isFalse();
    }
}
