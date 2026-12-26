package com.sportverify.api.record;

import lombok.Getter;

/**
 * 记录所有者看到的榜单贡献状态。
 *
 * <p>四类终态来自贡献账本与记录当前资格的组合判断；{@code WITHDRAWING} 和
 * {@code UNAVAILABLE} 分别是投影中的短暂状态和权威接口不可查时的显式降级，绝不伪造成
 * “不符合”或“已撤回”。</p>
 */
@Getter
public enum LeaderboardContributionState {

    /** 已通过运动判定且符合条件，但贡献账本尚无已计入记录（等待投影）。 */
    PENDING_CREDIT("待计入"),
    /** 贡献账本为 ACTIVE，记录当前仍符合计榜条件。 */
    CREDITED("已计入"),
    /** 记录当前不具备计榜条件，且从未产生贡献。 */
    INELIGIBLE("不符合计榜条件"),
    /** 贡献账本为 ROLLED_BACK，记录当前不具备计榜条件。 */
    WITHDRAWN("已撤回"),
    /** 账本仍为 ACTIVE，但记录已不符合条件，正在等待撤回收敛。 */
    WITHDRAWING("撤回处理中"),
    /**
     * 管理员已经作出终判，但记录库状态尚未应用该结论，榜单暂时无法据此入账或撤回。
     * 这是跨服务投影的过渡态，不应显示为“不符合条件”或“已撤回”。
     */
    SYNCING("同步中"),
    /** 榜单服务或贡献账本暂时不可查。 */
    UNAVAILABLE("暂不可查");

    private final String label;

    LeaderboardContributionState(String label) {
        this.label = label;
    }
}
