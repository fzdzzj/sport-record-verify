package com.sportverify.verify.algorithm.model;

import com.sportverify.api.verify.Verdict;
import com.sportverify.api.verify.BusinessReason;
import lombok.Builder;
import lombok.Data;

import java.math.BigDecimal;
import java.util.List;
import java.util.Map;

/**
 * 判定结果（规范「判定聚合」）。
 *
 * <p>verdict 见 {@link Verdict}；score = 50 + 20×HARD数 + 10×SOFT数（0-100）；
 * hits 为全部命中规则证据；preprocess 为预处理统计。</p>
 */
@Data
@Builder
public class VerdictResult {

    /** 记录ID（回填） */
    private Long recordId;

    /** 判定结论 */
    private Verdict verdict;

    /** 综合得分（0-100） */
    private int score;
    /** 稳定业务原因（不改变判定策略，仅解释反馈）。 */
    private BusinessReason businessReason;
    /** 初判核定里程（公里），历史判定可能缺失。 */
    private BigDecimal verifiedDistanceKm;
    private Integer verifiedDurationSeconds;
    private BigDecimal validCoverageRatio;
    private String ruleVersion;
    private String engineVersion;
    private String ruleSnapshot;
    /** 旧字段兼容镜像（新导入为实际 ID；旧库可能仍是旧表注释后缀，含旧源哈希形态）。 */
    private String roadDatasetVersion;
    /** 实际路网边集 ID（sports-roadnet:v1:&lt;64hex&gt;），透传自 mapmatch，不本地重算。 */
    private String roadDatasetId;
    /** 原始 OSM 文件 SHA-256（裸 64 位 hex），透传自 mapmatch，仅作溯源。 */
    private String sourceOsmSha256;
    private Map<String, String> ruleOutcomes;

    /** 命中规则证据列表（含 PREPROCESS_SUSPICIOUS 软证据） */
    private List<RuleHit> hits;

    /** 预处理统计 */
    private PreprocessResult preprocess;

    /** 是否已终判（VERIFYING 之外均可安全返回/缓存） */
    public boolean isFinal() {
        return verdict != null && verdict.isFinal();
    }
}
