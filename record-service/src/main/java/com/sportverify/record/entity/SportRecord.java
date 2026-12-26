package com.sportverify.record.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import com.sportverify.api.record.SportType;
import lombok.Data;

import java.math.BigDecimal;
import java.time.LocalDateTime;

/**
 * 运动记录主表实体（record_db.sport_record）。
 *
 * <p>不分片（规范「记录本身不分片」）：ShardingSphere 中未声明分片规则的表
 * 经 {@code !SINGLE} 声明后落到默认数据源单表；轨迹查询先查本表得到 user_id 再路由分片。</p>
 */
@Data
@TableName("sport_record")
public class SportRecord {

    /** 记录ID（自增） */
    @TableId(type = IdType.AUTO)
    private Long id;

    /** 客户端幂等键，在所属用户内唯一。 */
    private String requestId;

    /** 规范化申报内容指纹，迁移前记录为空。 */
    private String requestFingerprint;

    /** 活动身份指纹（已推导后的运动类型/起止时间/距离/时长/点位序列；用户内唯一，旧记录为空）。 */
    private String activityFingerprint;

    /** 所属用户（轨迹分片路由键来源） */
    private Long userId;

    /** 运动类型（SportType.code：1 RUNNING，2 CYCLING，3 WALKING；缺省回退 RUNNING） */
    private Integer sportType = SportType.RUNNING.getCode();

    /** 开始时间 */
    private LocalDateTime startTime;

    /** 结束时间 */
    private LocalDateTime endTime;

    /** 距离（公里） */
    private BigDecimal distance;

    /** 初判以有效轨迹核定的距离（公里）。历史未核定记录为空。 */
    private BigDecimal verifiedDistanceKm;

    private Integer verifiedDurationSeconds;

    private BigDecimal validCoverageRatio;

    /** 初判状态在记录库提交时设置，作为用户申诉窗口的起点。 */
    private LocalDateTime initialVerdictVisibleAt;

    /** 首次受理的申诉理由，在审核服务建单前也可恢复。 */
    private String appealReason;

    /** 时长（秒） */
    private Integer duration;

    /** 审核状态（RecordStatus.code，状态机见审批版 §5.1） */
    private Integer status;

    /** 可见性（RecordVisibility.code：0 公开/默认，1 好友可见，2 仅自己；读取面逐记录授权依据，见 TASK-221） */
    private Integer visibility;

    /** 轨迹点已归档标志（0 否 1 是，课题 3 冷热分离；归档任务置位，读路径据此路由） */
    private Integer archived;

    /** 乐观锁版本号（状态迁移 WHERE version 条件） */
    private Integer version;

    /** 创建时间 */
    private LocalDateTime createdAt;

    public BigDecimal verifiedOrSubmittedDistanceKm() {
        return verifiedDistanceKm == null ? distance : verifiedDistanceKm;
    }
}
