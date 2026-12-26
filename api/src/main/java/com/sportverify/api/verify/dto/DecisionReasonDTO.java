package com.sportverify.api.verify.dto;

import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.io.Serializable;

/**
 * 面向当事人的判定原因（由原始 {@code ruleHits} 证据归纳而来）。
 *
 * <p>同一规则/级别的多条原始命中会合并为一条，只保留可理解的标题、说明与出现次数，
 * 不透出窗口序号、原始指标等内部证据细节。</p>
 */
@Data
@NoArgsConstructor
@AllArgsConstructor
public class DecisionReasonDTO implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 规则编码，便于前端稳定分组（不直接展示为技术字段）。 */
    private String rule;

    /** 原始级别：HARD / SOFT / INFO。 */
    private String level;

    /** 简明标题。 */
    private String title;

    /** 面向当事人的说明。 */
    private String detail;

    /** 合并后的触发次数，至少为 1。 */
    private Integer occurrences;
}
