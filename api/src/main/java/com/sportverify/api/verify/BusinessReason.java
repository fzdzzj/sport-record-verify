package com.sportverify.api.verify;

/**
 * 校验结果的稳定业务原因码（对外契约，供记录详情与申诉展示使用）。
 *
 * <p>与规则命中明细不同，业务原因回答“为什么得到这个校验反馈”：
 * 轨迹本身质量不足、地图覆盖不足、匹配服务不可用，还是规则确实命中；
 * 无上述情况时为 {@link #NONE}。中文展示名由 {@link #label()} 提供，
 * 持久化与接口只依赖稳定的枚举名（code）。</p>
 */
public enum BusinessReason {

    /** 有效点不足、漂移占比过高，或仅有 R2 加速度/预处理软证据等轨迹质量问题。 */
    TRACK_QUALITY_INSUFFICIENT("轨迹质量不足"),

    /** R5 因采样点附近无已导入道路而跳过，无法据此判断离路。 */
    MAP_COVERAGE_INSUFFICIENT("地图覆盖不足"),

    /** R5 依赖的 mapmatch 不可用或返回空结果，本轮未取得匹配结论。 */
    MATCHING_SERVICE_UNAVAILABLE("匹配服务不可用"),

    /** 存在决定性的真实规则命中（如 R1/R3/R5 等），按现行策略处理。 */
    RULE_HIT("规则确实命中"),

    /** 未发现可解释为拒绝或校验能力不足的异常。 */
    NONE("校验通过");

    private final String label;

    BusinessReason(String label) {
        this.label = label;
    }

    /** 中文展示名；业务判断以枚举名（code）为准。 */
    public String label() {
        return label;
    }

    /** 按持久化/接口中的稳定 code 解析，未知或空值返回 null（兼容历史数据）。 */
    public static BusinessReason fromCode(String code) {
        if (code == null || code.isBlank()) {
            return null;
        }
        for (BusinessReason reason : values()) {
            if (reason.name().equals(code)) {
                return reason;
            }
        }
        return null;
    }
}
