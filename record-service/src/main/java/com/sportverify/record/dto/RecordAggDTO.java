package com.sportverify.record.dto;

import lombok.Data;

import java.math.BigDecimal;
import java.time.LocalDateTime;

/**
 * 个人统计聚合投影（仅供 Mapper 单行聚合语句承载，非对外契约）。
 *
 * <p>列名 → 属性映射依赖 {@code mybatis-plus.configuration.map-underscore-to-camel-case=true}
 * （既有全局配置，与其它实体一致）。</p>
 */
@Data
public class RecordAggDTO {

    /** 记录总数（COUNT(*)） */
    private Long totalCount;

    /** 通过终态的总里程，优先取核定值，历史空值回退申报值。 */
    private BigDecimal totalDistance;

    /** 通过终态记录数（COUNT(CASE WHEN status IN (2,5) THEN 1 END)） */
    private Long passCount;

    /** 记录创建时间（历史窗口投影遗留字段，现无查询投影） */
    private LocalDateTime createdAt;

    /** 单条记录里程（历史窗口投影遗留字段，现无查询投影，可能为 null） */
    private BigDecimal distance;
}
