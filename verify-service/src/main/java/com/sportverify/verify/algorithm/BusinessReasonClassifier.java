package com.sportverify.verify.algorithm;

import com.sportverify.api.verify.BusinessReason;
import com.sportverify.verify.algorithm.model.RuleHit;

import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 将规则命中与规则执行状态归类为稳定的业务原因。
 *
 * <p>归类不改变判定策略，只解释现有证据：</p>
 * <ol>
 *   <li>存在 R1/R3/R5 等决定性命中 → {@link BusinessReason#RULE_HIT}；</li>
 *   <li>仅有 R2 加速度或预处理漂移软证据 → {@link BusinessReason#TRACK_QUALITY_INSUFFICIENT}；</li>
 *   <li>无决定性命中时，按 R5 跳过原因区分地图覆盖不足、匹配服务不可用、轨迹质量不足；</li>
 *   <li>其余为 {@link BusinessReason#NONE}（R4 仅保留形状证据，不改变业务原因）。</li>
 * </ol>
 *
 * <p>R2 仅记录 SOFT 软证据时，真实城市骑行样本（Xiaomi 15T Pro 同路线设备子集）
 * 的触发点为静止重复坐标后的单点跳变；在证据不足以调整规则阈值前，仍维持现行
 * 判定策略，但把这类非决定性质量证据与已确认离路/超速等规则命中区分开。</p>
 */
public final class BusinessReasonClassifier {

    /** 仅表示轨迹采集质量、不足以单独证明作弊的 SOFT 证据。 */
    private static final Set<String> QUALITY_HITS = Set.of("R2_ACCEL", "PREPROCESS_SUSPICIOUS");

    /** 只保留形状证据、不参与拒绝的业务原因判断。 */
    private static final Set<String> NON_DECISIVE_HITS = Set.of("R4_DISTANCE");

    private BusinessReasonClassifier() {
    }

    /**
     * 归类业务原因。
     *
     * @param hits    全部规则命中（含 PREPROCESS_SUSPICIOUS），可为 null
     * @param outcomes 规则执行状态（HIT/NO_HIT/SKIPPED_*），可为 null
     * @return 稳定业务原因；入参无可用证据时返回 NONE
     */
    public static BusinessReason classify(List<RuleHit> hits, Map<String, String> outcomes) {
        List<RuleHit> safeHits = hits == null ? List.of() : hits;
        boolean qualityHit = false;
        for (RuleHit hit : safeHits) {
            if (hit == null || hit.getRule() == null) {
                continue;
            }
            if (NON_DECISIVE_HITS.contains(hit.getRule())) {
                continue;
            }
            if (QUALITY_HITS.contains(hit.getRule())) {
                qualityHit = true;
                continue;
            }
            return BusinessReason.RULE_HIT;
        }
        if (qualityHit) {
            return BusinessReason.TRACK_QUALITY_INSUFFICIENT;
        }

        Map<String, String> safeOutcomes = outcomes == null ? Map.of() : outcomes;
        String r5 = safeOutcomes.get("R5_OFFROAD");
        if ("SKIPPED_NO_NEARBY_ROADS".equals(r5)) {
            return BusinessReason.MAP_COVERAGE_INSUFFICIENT;
        }
        if ("SKIPPED_MAPMATCH_UNAVAILABLE".equals(r5) || "SKIPPED_MAPMATCH_EMPTY_RESPONSE".equals(r5)) {
            return BusinessReason.MATCHING_SERVICE_UNAVAILABLE;
        }
        if ("SKIPPED_TOO_FEW_POINTS".equals(r5)
                || safeOutcomes.values().stream().anyMatch("SKIPPED_TOO_FEW_POINTS"::equals)) {
            return BusinessReason.TRACK_QUALITY_INSUFFICIENT;
        }
        return BusinessReason.NONE;
    }
}
