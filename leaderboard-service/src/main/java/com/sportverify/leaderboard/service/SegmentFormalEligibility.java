package com.sportverify.leaderboard.service;

import com.sportverify.api.record.RecordStatus;
import com.sportverify.api.record.RecordVisibility;
import com.sportverify.api.record.dto.LeaderboardRecordSource;

import java.math.BigDecimal;
import java.util.Objects;

/**
 * 正式赛段成绩的计榜资格口径。
 *
 * <p>与 {@code SegmentEffortService} 的核验任务共用同一组规则：记录必须公开、处于通过/
 * 复审通过终态、有运动类型、核定里程为正且有效采样时间覆盖率不低于 80%。展示层只消费
 * 这里给出的结论，不重复实现规则。</p>
 */
public final class SegmentFormalEligibility {

    /** 有效采样时间覆盖率下限（与赛段核验任务保持一致）。 */
    static final BigDecimal MIN_COVERAGE = new BigDecimal("0.8000");

    public static final String REASON_RECORD_NOT_FOUND = "RECORD_NOT_FOUND";
    public static final String REASON_NOT_PUBLIC = "NOT_PUBLIC";
    public static final String REASON_STATUS_NOT_PASSED = "STATUS_NOT_PASSED";
    public static final String REASON_SPORT_TYPE_MISSING = "SPORT_TYPE_MISSING";
    public static final String REASON_NO_VERIFIED_DISTANCE = "NO_VERIFIED_DISTANCE";
    public static final String REASON_INSUFFICIENT_COVERAGE = "INSUFFICIENT_COVERAGE";

    private SegmentFormalEligibility() {
    }

    /**
     * 返回不具备计榜资格的原因；满足全部条件时返回 null。
     */
    public static String ineligibleReason(LeaderboardRecordSource record) {
        if (record == null) {
            return REASON_RECORD_NOT_FOUND;
        }
        if (!Objects.equals(record.getVisibility(), RecordVisibility.PUBLIC.getCode())) {
            return REASON_NOT_PUBLIC;
        }
        if (!Objects.equals(record.getStatus(), RecordStatus.PASSED.getCode())
                && !Objects.equals(record.getStatus(), RecordStatus.RE_PASSED.getCode())) {
            return REASON_STATUS_NOT_PASSED;
        }
        if (record.getSportType() == null) {
            return REASON_SPORT_TYPE_MISSING;
        }
        if (record.getVerifiedDistanceKm() == null || record.getVerifiedDistanceKm().signum() <= 0) {
            return REASON_NO_VERIFIED_DISTANCE;
        }
        if (record.getValidCoverageRatio() == null
                || record.getValidCoverageRatio().compareTo(MIN_COVERAGE) < 0) {
            return REASON_INSUFFICIENT_COVERAGE;
        }
        return null;
    }

    /** 是否具备正式赛段计榜资格。 */
    public static boolean eligible(LeaderboardRecordSource record) {
        return ineligibleReason(record) == null;
    }

    /** 面向记录所有者的资格说明；reason 为 null 时返回 null。 */
    public static String ineligibleMessage(LeaderboardRecordSource record, String reason) {
        if (reason == null) {
            return null;
        }
        return switch (reason) {
            case REASON_NOT_PUBLIC -> visibilityMessage(record);
            case REASON_STATUS_NOT_PASSED -> statusMessage(record);
            case REASON_SPORT_TYPE_MISSING -> "记录缺少运动类型，不满足赛段计榜条件。";
            case REASON_NO_VERIFIED_DISTANCE -> "核定里程为 0 或缺失，不满足赛段计榜条件。";
            case REASON_INSUFFICIENT_COVERAGE -> "有效采样时间覆盖率不足 80%，不满足赛段计榜条件。";
            case REASON_RECORD_NOT_FOUND -> "记录不存在或已删除，无法参与赛段正式榜。";
            default -> "当前记录不满足赛段计榜条件。";
        };
    }

    private static String visibilityMessage(LeaderboardRecordSource record) {
        if (Objects.equals(record.getVisibility(), RecordVisibility.FRIENDS.getCode())) {
            return "好友可见的记录不参与公开赛段正式榜。";
        }
        return "仅自己可见的记录不参与赛段正式榜。";
    }

    private static String statusMessage(LeaderboardRecordSource record) {
        Integer status = record.getStatus();
        if (Objects.equals(status, RecordStatus.SUBMITTED.getCode())
                || Objects.equals(status, RecordStatus.VERIFYING.getCode())) {
            return "运动判定仍在处理，尚未通过，暂不生成正式赛段成绩。";
        }
        if (Objects.equals(status, RecordStatus.APPEALING.getCode())) {
            return "申诉处理中，赛段成绩暂不计入正式榜。";
        }
        if (Objects.equals(status, RecordStatus.MANUAL_REVIEW.getCode())) {
            return "运动判定仍在人工处理，暂不生成正式赛段成绩。";
        }
        if (Objects.equals(status, RecordStatus.REJECTED.getCode())
                || Objects.equals(status, RecordStatus.RE_CONFIRMED.getCode())) {
            return "运动判定未通过或终审维持拒绝，赛段成绩不计入正式榜。";
        }
        return "运动记录当前状态不满足赛段计榜条件。";
    }
}
