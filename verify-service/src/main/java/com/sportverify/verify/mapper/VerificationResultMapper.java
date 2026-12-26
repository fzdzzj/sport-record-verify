package com.sportverify.verify.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.sportverify.verify.entity.VerificationResult;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Update;

/**
 * 校验结果 Mapper（verify_db.verification_result）。
 */
public interface VerificationResultMapper extends BaseMapper<VerificationResult> {

    /**
     * 初始化校验中占位（INSERT IGNORE：record_id 主键幂等，重复触发不报错）。
     * 对应状态机 SUBMITTED→VERIFYING 副作用「写 verification_result(VERIFYING)」。
     */
    @Insert("INSERT IGNORE INTO verification_result (record_id, verdict, checked_at) " +
            "VALUES (#{recordId}, 0, NOW())")
    int initVerifying(@Param("recordId") Long recordId);

    /** 首个终判获胜，后续重试不能覆盖初判证据。 */
    @Update("UPDATE verification_result SET verdict = #{verdict}, " +
            "initial_verdict = COALESCE(initial_verdict, #{verdict}), score = #{score}, " +
            "verified_distance_km = #{verifiedDistanceKm}, verified_duration_seconds = #{verifiedDurationSeconds}, " +
            "valid_coverage_ratio = #{validCoverageRatio}, business_reason_code = #{businessReasonCode}, " +
            "rule_hits = #{ruleHits}, checked_at = #{checkedAt} " +
            "WHERE record_id = #{recordId} AND verdict = 0")
    int finalizeVerifying(VerificationResult result);

    /** 终审只更新对外有效的结论，初判评分、证据和时间仍可回看。 */
    @Update("UPDATE verification_result SET verdict = #{verdict} " +
            "WHERE record_id = #{recordId} AND verdict IN (1, 2)")
    int updateAppealVerdict(@Param("recordId") Long recordId, @Param("verdict") Integer verdict);
}
