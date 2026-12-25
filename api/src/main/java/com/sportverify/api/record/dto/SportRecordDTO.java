package com.sportverify.api.record.dto;

import lombok.Data;
import com.sportverify.api.verify.dto.AppealDTO;
import com.sportverify.api.verify.dto.VerificationResultDTO;

import java.io.Serializable;
import java.math.BigDecimal;
import java.time.LocalDateTime;

/**
 * 运动记录 DTO（record-api 契约）。
 *
 * <p>对应 record_db.sport_record，字段与审批版 §6.2 一致，
 * 供跨服务传递记录概要（如校验完成回调、榜单入榜事件）。</p>
 */
@Data
public class SportRecordDTO implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 记录ID */
    private Long id;

    /** 客户端幂等键 */
    private String requestId;

    /** 所属用户 */
    private Long userId;

    /** 运动类型（SportType.code：1 RUNNING，2 CYCLING，3 WALKING；缺省回退 RUNNING） */
    private Integer sportType;

    /** 开始时间 */
    private LocalDateTime startTime;

    /** 结束时间 */
    private LocalDateTime endTime;

    /** 距离（公里） */
    private BigDecimal distance;

    /** 核定距离（公里）。历史数据或未完成核验时为空。 */
    private BigDecimal verifiedDistanceKm;

    private Integer verifiedDurationSeconds;

    private BigDecimal validCoverageRatio;

    private LocalDateTime initialVerdictVisibleAt;

    /** 时长（秒） */
    private Integer duration;

    /** 审核状态（状态机见 §5.1） */
    private Integer status;

    /** 可见性（RecordVisibility.code：0 公开/默认，1 好友可见，2 仅自己；TASK-245 B22 记录详情展示与原地修改） */
    private Integer visibility;

    /** 乐观锁版本号 */
    private Integer version;

    /** 创建时间 */
    private LocalDateTime createdAt;

    // 以下三组仅在本人记录详情（GET /record/api/records/{id}）中组装；
    // 内部 getRecord 状态回调和提交响应保持为空，避免无谓的跨服务调用。

    /** 运动判定与面向当事人的原因。 */
    private VerificationResultDTO verificationResult;

    /** 仅记录所有者可见的申诉/终判历史；不包含管理员账号。 */
    private AppealDTO appeal;

    /** 榜单贡献状态（与运动判定分开呈现）。 */
    private LeaderboardContributionViewDTO leaderboardContribution;
}
