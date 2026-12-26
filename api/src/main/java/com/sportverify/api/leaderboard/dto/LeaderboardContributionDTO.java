package com.sportverify.api.leaderboard.dto;

import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;
import java.time.LocalDateTime;

/**
 * 榜单贡献账本原始只读视图（leaderboard-service 内部查询）。
 *
 * <p>status：0 ACTIVE（已计入），1 ROLLED_BACK（已撤回）。没有贡献行时接口返回 data=null，
 * 由记录服务结合运动判定/可见性判断“待计入”还是“不符合计榜条件”。</p>
 */
@Data
public class LeaderboardContributionDTO implements Serializable {

    private static final long serialVersionUID = 1L;

    private Long recordId;

    private Long userId;

    private BigDecimal distance;

    private Integer status;

    private LocalDateTime settledAt;
}
