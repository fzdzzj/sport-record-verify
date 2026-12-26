package com.sportverify.api.verify;

/**
 * 管理员申诉案件详情中记录摘要的查询结果状态（不依赖 record 是否为 null 推断）。
 *
 * <p>{@link #AVAILABLE} 表示已成功读到记录摘要；{@link #UNAVAILABLE} 表示记录服务
 * 不可用或返回无效数据，此时 {@code record} 为空但申诉与初判证据仍可返回。</p>
 */
public enum RecordQueryStatus {

    /** 记录摘要查询成功 */
    AVAILABLE,

    /** 记录摘要暂不可查 */
    UNAVAILABLE
}
