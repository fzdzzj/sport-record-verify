package com.sportverify.api.leaderboard.dto;

import lombok.Data;

import java.io.Serializable;
import java.util.ArrayList;
import java.util.List;

/**
 * 单次运动的赛段正式成绩视图（leaderboard-service 服务端判定）。
 *
 * <p>本视图只描述<b>当前成绩版本</b>的正式赛段核验结果，不属于路线预览，也不包含旧版
 * 客户端自报成绩。{@code eligible}、{@code status} 与 {@code ineligibleReason} 均由服务端
 * 依据记录当前状态和赛段核验任务状态给出，调用方不得自行推断。</p>
 */
@Data
public class RecordSegmentResultsDTO implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 当前记录版本已完成正式赛段核验，segments 为当前版本命中明细（可为空）。 */
    public static final String STATUS_VERIFIED = "VERIFIED";
    /** 记录当前满足计榜资格，但当前记录版本的赛段核验任务尚未完成。 */
    public static final String STATUS_PENDING = "PENDING";
    /** 记录当前不满足正式赛段计榜资格（私密、未通过、覆盖率不足等）。 */
    public static final String STATUS_INELIGIBLE = "INELIGIBLE";
    /** 当前部署未启用独立榜单投影，正式赛段成绩不可用（仅有历史自报榜）。 */
    public static final String STATUS_DISABLED = "DISABLED";

    /** 记录 ID。 */
    private Long recordId;
    /** 本次判定所依据的记录版本。 */
    private Integer recordVersion;
    /** 记录当前是否满足正式赛段计榜资格（服务端规则判定）。 */
    private Boolean eligible;
    /** 不具备资格时的机器可读原因；具备资格时为 null。 */
    private String ineligibleReason;
    /** 不具备资格时的中文说明（服务端生成）；具备资格时为 null。 */
    private String ineligibleMessage;
    /** VERIFIED / PENDING / INELIGIBLE / DISABLED，见本类常量。 */
    private String status;
    /** 当前记录版本是否存在未完成的赛段核验任务。 */
    private Boolean pending;
    /** 当前记录版本已核验命中的赛段，按耗时升序；仅在 VERIFIED 时有值。 */
    private List<SegmentResult> segments = new ArrayList<>();

    /** 单条已核验的赛段成绩。 */
    @Data
    public static class SegmentResult implements Serializable {

        private static final long serialVersionUID = 1L;

        private Long segmentId;
        private String segmentName;
        /** 该成绩对应的赛段定义版本（活动开始时所处的有效版本）。 */
        private Long segmentVersion;
        /** 赛段当前最新定义版本；与 segmentVersion 不同说明该成绩属于历史版本。 */
        private Long currentSegmentVersion;
        private Double segmentLengthMeters;
        /** 服务端保存轨迹核验后的净耗时（秒）。 */
        private Long elapsedSeconds;
    }
}
