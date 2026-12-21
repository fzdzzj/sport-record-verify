package com.sportverify.api.record.dto;

import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.Digits;
import jakarta.validation.constraints.Min;
import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.io.Serializable;
import java.math.BigDecimal;

/**
 * 状态回调 DTO（record-api 契约，规范「校验状态机」）。
 *
 * <p>verify-service 判定/终判后回调 record-service 驱动状态迁移，
 * 携带 fromStatus + version 构成乐观锁条件（冲突返回 3003）。核定指标仅在初判时填写。</p>
 */
@Data
@NoArgsConstructor
@AllArgsConstructor
public class StatusCallbackDTO implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 记录ID（必填） */
    @NotNull(message = "recordId 不能为空")
    private Long recordId;

    /** 期望的当前状态（乐观锁条件一，必填） */
    @NotNull(message = "fromStatus 不能为空")
    private Integer fromStatus;

    /** 目标状态（PASSED/REJECTED/RE_PASSED/RE_CONFIRMED，必填） */
    @NotNull(message = "toStatus 不能为空")
    private Integer toStatus;

    /** 期望的版本号（乐观锁条件二，必填） */
    @NotNull(message = "version 不能为空")
    private Integer version;

    /** 初判核定距离（公里）。缺省兼容旧判定服务，申诉仅变更有效状态。 */
    @DecimalMin("0.00")
    @Digits(integer = 6, fraction = 2)
    private BigDecimal verifiedDistanceKm;

    @Min(0)
    private Integer verifiedDurationSeconds;

    @DecimalMin("0.0000")
    @DecimalMax("1.0000")
    @Digits(integer = 1, fraction = 4)
    private BigDecimal validCoverageRatio;

    public StatusCallbackDTO(Long recordId, Integer fromStatus, Integer toStatus, Integer version) {
        this(recordId, fromStatus, toStatus, version, null, null, null);
    }

    public StatusCallbackDTO(Long recordId, Integer fromStatus, Integer toStatus, Integer version,
                             BigDecimal verifiedDistanceKm) {
        this(recordId, fromStatus, toStatus, version, verifiedDistanceKm, null, null);
    }
}
