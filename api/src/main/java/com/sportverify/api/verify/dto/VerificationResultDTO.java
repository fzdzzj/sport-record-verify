package com.sportverify.api.verify.dto;

import lombok.Data;

import java.io.Serializable;
import java.time.LocalDateTime;
import java.util.List;

/**
 * 校验结果 DTO（verify-api 契约）。
 *
 * <p>对应 verify_db.verification_result，供消费方（record-service）读取
 * 判定结论与命中规则证据明细。</p>
 */
@Data
public class VerificationResultDTO implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 记录ID */
    private Long recordId;

    /** 判定：0 VERIFYING，1 PASSED，2 REJECTED */
    private Integer verdict;

    /** 初判结论：终审改判后仍保留（历史证据缺失时回退当前 verdict）。 */
    private Integer initialVerdict;

    /** 综合得分（0-100） */
    private Integer score;

    /** 稳定业务原因码（BusinessReason 枚举名；历史未回填判定可能为空） */
    private String businessReasonCode;

    /** 业务原因中文展示名（由 businessReasonCode 派生） */
    private String businessReasonLabel;

    /** 命中规则证据明细（JSON 字符串） */
    private String ruleHits;

    /** 由 ruleHits 归纳出的简明原因，面向记录所有者/普通用户。 */
    private List<DecisionReasonDTO> decisionReasons;

    /** 判定时间 */
    private LocalDateTime checkedAt;
}
