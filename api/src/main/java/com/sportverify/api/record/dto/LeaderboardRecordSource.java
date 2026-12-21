package com.sportverify.api.record.dto;

import lombok.Data;

import java.math.BigDecimal;
import java.time.LocalDate;
import java.time.LocalDateTime;

/** Record-owned snapshot. An explicitly empty result represents a deleted or unknown record. */
@Data
public class LeaderboardRecordSource {
    private Long id;
    private Long userId;
    private Integer status;
    private int version;
    private Integer visibility;
    private Integer sportType;
    private BigDecimal distance;
    private BigDecimal verifiedDistanceKm;
    private BigDecimal validCoverageRatio;
    private Long clubId;
    private Integer clubStatus;
    private BigDecimal clubDistanceMeters;
    private LocalDate clubWeekStart;
    private LocalDateTime clubCreditedAt;
    private LocalDateTime clubReversedAt;
}
