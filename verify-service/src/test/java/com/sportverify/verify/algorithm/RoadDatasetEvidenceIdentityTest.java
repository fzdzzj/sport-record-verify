package com.sportverify.verify.algorithm;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sportverify.api.mapmatch.MapMatchApi;
import com.sportverify.api.mapmatch.dto.MapMatchRequestDTO;
import com.sportverify.api.mapmatch.dto.MapMatchResultDTO;
import com.sportverify.api.record.dto.TrackPointDTO;
import com.sportverify.common.result.Result;
import com.sportverify.verify.algorithm.model.Point;
import com.sportverify.verify.algorithm.model.VerdictResult;
import com.sportverify.verify.algorithm.rule.R5OffRoadRule;
import com.sportverify.verify.config.VerifyProperties;
import com.sportverify.verify.service.DecisionReasonTranslator;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * 路网身份从 mapmatch 到 R5/VerifyEngine/VerdictResult/证据 JSON 的逐字段透传，
 * 以及旧证据行（只有旧 roadDatasetVersion=sha256:&lt;hex&gt;）仍可解析。
 */
class RoadDatasetEvidenceIdentityTest {

    private static final String ACTUAL_ID =
            "sports-roadnet:v1:70adbed0a66dc9d8d5d8874ea7052b19253ca7bddb249b4412ca8755962dc5af";
    private static final String SOURCE_SHA =
            "6fb0f544fe1abae17079210f476905077465f1bb7c016e280c785572ebbb002f";
    private static final String LEGACY_VERSION = "sha256:" + SOURCE_SHA;

    private static List<TrackPointDTO> trackPoints(int n) {
        List<TrackPointDTO> out = new ArrayList<>();
        for (int i = 0; i < n; i++) {
            TrackPointDTO p = new TrackPointDTO();
            p.setSeq(i);
            p.setLat(BigDecimal.valueOf(31.2300 + i * 0.00005));
            p.setLng(BigDecimal.valueOf(121.4737));
            p.setTs(1_700_000_000_000L + i * 1000L);
            out.add(p);
        }
        return out;
    }

    /** mapmatch 响应桩：实际 ID 与源 SHA 各自独立，旧字段为历史兼容值。 */
    private static MapMatchApi apiWithIdentity() {
        return new MapMatchApi() {
            @Override
            public Result<MapMatchResultDTO> match(MapMatchRequestDTO request) {
                int n = request.getPoints().size();
                MapMatchResultDTO dto = new MapMatchResultDTO(0.4, 0.6, 90.0, 120.0, n, n);
                dto.setSamplesWithNearbyRoad(n);
                dto.setRoadDatasetVersion(LEGACY_VERSION);
                dto.setRoadDatasetId(ACTUAL_ID);
                dto.setSourceOsmSha256(SOURCE_SHA);
                return Result.success(dto);
            }
        };
    }

    @Test
    void R5评估_原样透传实际ID与源SHA() {
        R5OffRoadRule rule = new R5OffRoadRule(apiWithIdentity());
        List<Point> points = new TrackPreprocessor().preprocess(trackPoints(20), 20).getValidPoints();
        R5OffRoadRule.Evaluation evaluation = rule.evaluateWithEvidence(points, new VerifyProperties().getRules());

        assertThat(evaluation.outcome()).isEqualTo("HIT");
        assertThat(evaluation.roadDatasetId()).isEqualTo(ACTUAL_ID);
        assertThat(evaluation.sourceOsmSha256()).isEqualTo(SOURCE_SHA);
        assertThat(evaluation.roadDatasetVersion()).isEqualTo(LEGACY_VERSION);
        assertThat(evaluation.roadDatasetId()).isNotEqualTo(evaluation.sourceOsmSha256());
    }

    @Test
    void VerifyEngine与证据JSON_记录同一实际ID与源SHA_旧字段保留() throws Exception {
        VerifyEngine engine = new VerifyEngine(new TrackPreprocessor(),
                List.of(new R5OffRoadRule(apiWithIdentity())));
        VerdictResult result = engine.verify(trackPoints(20), new VerifyProperties());

        assertThat(result.getRoadDatasetId()).isEqualTo(ACTUAL_ID);
        assertThat(result.getSourceOsmSha256()).isEqualTo(SOURCE_SHA);
        assertThat(result.getRoadDatasetVersion()).isEqualTo(LEGACY_VERSION);
        assertThat(result.getRoadDatasetId()).isNotEqualTo(result.getSourceOsmSha256());

        ObjectMapper objectMapper = new ObjectMapper();
        JsonNode evidence = objectMapper.readTree(EvidenceJsonBuilder.build(result, objectMapper));
        assertThat(evidence.path("roadDatasetId").asText()).isEqualTo(ACTUAL_ID);
        assertThat(evidence.path("sourceOsmSha256").asText()).isEqualTo(SOURCE_SHA);
        assertThat(evidence.path("roadDatasetVersion").asText()).isEqualTo(LEGACY_VERSION);
        assertThat(evidence.path("ruleOutcomes").path("R5_OFFROAD").asText()).isEqualTo("HIT");
    }

    @Test
    void 旧evidence行仅有旧roadDatasetVersion_不改写仍可解析() {
        String legacyEvidence = "{\"verdict\":\"PASSED\",\"score\":50,\"hits\":[],"
                + "\"roadDatasetVersion\":\"" + LEGACY_VERSION + "\",\"ruleOutcomes\":{}}";
        ObjectMapper objectMapper = new ObjectMapper();

        assertThat(DecisionReasonTranslator.translate(legacyEvidence, objectMapper)).isEmpty();
        JsonNode node;
        try {
            node = objectMapper.readTree(legacyEvidence);
        } catch (Exception e) {
            throw new AssertionError("旧证据行必须仍是合法 JSON", e);
        }
        assertThat(node.path("roadDatasetVersion").asText()).isEqualTo(LEGACY_VERSION);
        assertThat(node.has("roadDatasetId")).isFalse();
        assertThat(node.has("sourceOsmSha256")).isFalse();
    }
}
