package com.sportverify.verify.algorithm;

import com.sportverify.api.verify.BusinessReason;
import com.sportverify.verify.algorithm.model.RuleHit;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

/** 业务原因归类：四类业务原因与通过态的稳定映射。 */
class BusinessReasonClassifierTest {

    private static RuleHit hit(String rule, RuleLevel level) {
        return new RuleHit(rule, level, "detail");
    }

    private static Map<String, String> outcomes(String r5) {
        return Map.of(
                "R1_SPEED", "NO_HIT",
                "R2_ACCEL", "NO_HIT",
                "R3_STAY", "NO_HIT",
                "R4_DISTANCE", "NO_HIT",
                "R5_OFFROAD", r5);
    }

    @Test
    void r2SoftOnly_isTrackQualityInsufficient() {
        BusinessReason reason = BusinessReasonClassifier.classify(
                List.of(hit("R2_ACCEL", RuleLevel.SOFT)), outcomes("NO_HIT"));
        assertThat(reason).isEqualTo(BusinessReason.TRACK_QUALITY_INSUFFICIENT);
    }

    @Test
    void r2WithR4_isStillTrackQualityInsufficient() {
        BusinessReason reason = BusinessReasonClassifier.classify(
                List.of(hit("R4_DISTANCE", RuleLevel.SOFT), hit("R2_ACCEL", RuleLevel.SOFT)),
                outcomes("NO_HIT"));
        assertThat(reason).isEqualTo(BusinessReason.TRACK_QUALITY_INSUFFICIENT);
    }

    @Test
    void preprocessSuspiciousOnly_isTrackQualityInsufficient() {
        BusinessReason reason = BusinessReasonClassifier.classify(
                List.of(hit("PREPROCESS_SUSPICIOUS", RuleLevel.SOFT)), outcomes("NO_HIT"));
        assertThat(reason).isEqualTo(BusinessReason.TRACK_QUALITY_INSUFFICIENT);
    }

    @Test
    void r5Hit_isRuleHit() {
        assertThat(BusinessReasonClassifier.classify(
                List.of(hit("R5_OFFROAD", RuleLevel.SOFT), hit("R4_DISTANCE", RuleLevel.SOFT)),
                outcomes("HIT"))).isEqualTo(BusinessReason.RULE_HIT);
        assertThat(BusinessReasonClassifier.classify(
                List.of(hit("R5_OFFROAD", RuleLevel.HARD)), outcomes("HIT")))
                .isEqualTo(BusinessReason.RULE_HIT);
    }

    @Test
    void r1AndR3HardHit_isRuleHit() {
        assertThat(BusinessReasonClassifier.classify(
                List.of(hit("R1_SPEED", RuleLevel.HARD)), outcomes("NO_HIT")))
                .isEqualTo(BusinessReason.RULE_HIT);
        assertThat(BusinessReasonClassifier.classify(
                List.of(hit("R3_STAY", RuleLevel.HARD)), outcomes("NO_HIT")))
                .isEqualTo(BusinessReason.RULE_HIT);
    }

    @Test
    void r2PlusR5Hit_isRuleHit() {
        BusinessReason reason = BusinessReasonClassifier.classify(
                List.of(hit("R2_ACCEL", RuleLevel.SOFT), hit("R5_OFFROAD", RuleLevel.SOFT)),
                outcomes("HIT"));
        assertThat(reason).isEqualTo(BusinessReason.RULE_HIT);
    }

    @Test
    void noNearbyRoads_isMapCoverageInsufficient() {
        BusinessReason reason = BusinessReasonClassifier.classify(
                List.of(), outcomes("SKIPPED_NO_NEARBY_ROADS"));
        assertThat(reason).isEqualTo(BusinessReason.MAP_COVERAGE_INSUFFICIENT);
    }

    @Test
    void mapmatchUnavailableOrEmpty_isMatchingServiceUnavailable() {
        assertThat(BusinessReasonClassifier.classify(
                List.of(), outcomes("SKIPPED_MAPMATCH_UNAVAILABLE")))
                .isEqualTo(BusinessReason.MATCHING_SERVICE_UNAVAILABLE);
        assertThat(BusinessReasonClassifier.classify(
                List.of(), outcomes("SKIPPED_MAPMATCH_EMPTY_RESPONSE")))
                .isEqualTo(BusinessReason.MATCHING_SERVICE_UNAVAILABLE);
    }

    @Test
    void r5TooFewPoints_isTrackQualityInsufficient() {
        assertThat(BusinessReasonClassifier.classify(
                List.of(), outcomes("SKIPPED_TOO_FEW_POINTS")))
                .isEqualTo(BusinessReason.TRACK_QUALITY_INSUFFICIENT);
    }

    @Test
    void cleanPassAndR4OnlyPass_isNone() {
        assertThat(BusinessReasonClassifier.classify(List.of(), outcomes("NO_HIT")))
                .isEqualTo(BusinessReason.NONE);
        assertThat(BusinessReasonClassifier.classify(
                List.of(hit("R4_DISTANCE", RuleLevel.SOFT)), outcomes("NO_HIT")))
                .isEqualTo(BusinessReason.NONE);
    }

    @Test
    void labelsAndCodesAreStable() {
        assertThat(BusinessReason.TRACK_QUALITY_INSUFFICIENT.label()).isEqualTo("轨迹质量不足");
        assertThat(BusinessReason.MAP_COVERAGE_INSUFFICIENT.label()).isEqualTo("地图覆盖不足");
        assertThat(BusinessReason.MATCHING_SERVICE_UNAVAILABLE.label()).isEqualTo("匹配服务不可用");
        assertThat(BusinessReason.RULE_HIT.label()).isEqualTo("规则确实命中");
        assertThat(BusinessReason.NONE.label()).isEqualTo("校验通过");
        assertThat(BusinessReason.fromCode("MAP_COVERAGE_INSUFFICIENT"))
                .isEqualTo(BusinessReason.MAP_COVERAGE_INSUFFICIENT);
        assertThat(BusinessReason.fromCode("UNKNOWN")).isNull();
        assertThat(BusinessReason.fromCode(null)).isNull();
    }
}
