package com.sportverify.verify.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.math.BigDecimal;
import java.time.LocalDateTime;

/**
 * 校验结果实体（verify_db.verification_result，规范「判定聚合」）。
 *
 * <p>主键为 record_id。证据、评分与核定里程由首次终判写入。</p>
 */
@Data
@TableName("verification_result")
public class VerificationResult {

    /** 记录ID（主键 = 幂等锚点） */
    @TableId(value = "record_id", type = IdType.INPUT)
    private Long recordId;

    /** 判定：0 VERIFYING，1 PASSED，2 REJECTED（Verdict.code） */
    private Integer verdict;

    /** 初判结论；终审改判后仍保留，用于区分“初判原因”和当前生效结论。 */
    private Integer initialVerdict;

    /** 综合得分（0-100）：50 + 20×HARD + 10×SOFT */
    private Integer score;
    /** 初判核定里程（公里），历史判定可能缺失。 */
    private BigDecimal verifiedDistanceKm;

    private Integer verifiedDurationSeconds;

    private BigDecimal validCoverageRatio;

    /** 稳定业务原因码（初判时写入；历史行可为空，由证据 JSON 兜底解析） */
    private String businessReasonCode;

    /** 证据 JSON（verdict/score/hits[rule+level+detail]/preprocess，规范「证据 JSON 完整」） */
    private String ruleHits;

    /** 判定时间 */
    private LocalDateTime checkedAt;
}
