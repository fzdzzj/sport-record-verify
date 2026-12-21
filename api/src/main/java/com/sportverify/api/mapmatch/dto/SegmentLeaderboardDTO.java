package com.sportverify.api.mapmatch.dto;

import lombok.Data;

import java.io.Serializable;

/**
 * 历史赛段上报条目。
 *
 * <p>数据源为 Redis ZSet {@code leaderboard:segment:{segmentId}}
 * （member=userId，score=客户端上报的耗时，升序），供只读展示。</p>
 */
@Data
public class SegmentLeaderboardDTO implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 以历史上报耗时升序排列，从 1 开始。 */
    private Integer rank;

    /** 用户 ID（ZSet member） */
    private Long userId;

    /** 昵称（经 user-service 批量查询；用户缺失时以「用户{id}」兜底） */
    private String nickname;

    /** 历史上报耗时（秒，ZSet score）。 */
    private Long elapsedSeconds;

    /** 兼容字段，历史条目返回 0。 */
    private Long recordId;

    private Long segmentVersion;

    private Double segmentLengthMeters;

    private Boolean verified;

    /** 兼容字段，历史条目缺少对应赛段的可靠里程，返回 "-"。 */
    private String paceFormatted;
}
