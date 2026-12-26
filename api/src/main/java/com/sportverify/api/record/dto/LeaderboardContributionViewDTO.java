package com.sportverify.api.record.dto;

import com.sportverify.api.record.LeaderboardContributionState;
import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;
import java.time.LocalDateTime;

/**
 * 记录详情里的榜单贡献摘要。运动判定与榜单贡献是两件事，因此单独成组返回。
 */
@Data
public class LeaderboardContributionViewDTO implements Serializable {

    private static final long serialVersionUID = 1L;

    private Long recordId;

    private LeaderboardContributionState state;

    /** 中文状态标签，便于页面直接展示。 */
    private String label;

    /** 对当前状态的用户可读说明。 */
    private String message;

    /** 贡献里程（公里）；待计入时展示预计贡献，不可判断时为空。 */
    private BigDecimal distance;

    /** 贡献账本结算时间；尚未结算时为空。 */
    private LocalDateTime settledAt;

    /** 是否可稍后重试查询（服务不可查或投影过渡态为 true）。 */
    private Boolean retryable;
}
