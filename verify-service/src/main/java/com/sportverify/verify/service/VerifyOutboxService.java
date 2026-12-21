package com.sportverify.verify.service;

import com.sportverify.api.verify.Verdict;
import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.ResultCode;
import com.sportverify.verify.entity.VerificationResult;
import com.sportverify.verify.mapper.AppealMapper;
import com.sportverify.verify.mapper.VerificationResultMapper;
import com.sportverify.verify.mapper.VerifyEventOutboxMapper;
import com.sportverify.verify.mq.VerifyEventProducer;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 判定、申诉终判及相应 outbox 事件的本地事务边界。 */
@Service
@RequiredArgsConstructor
public class VerifyOutboxService {

    private final VerificationResultMapper verificationResultMapper;
    private final AppealMapper appealMapper;
    private final VerifyEventOutboxMapper outboxMapper;
    private final VerifyEventProducer verifyEventProducer;

    /** 首个终判与待发行事件同事务提交。 */
    @Transactional(rollbackFor = Exception.class)
    public boolean persistResultAndEvent(VerificationResult result, Long userId) {
        if (verificationResultMapper.finalizeVerifying(result) == 0) {
            return false;
        }
        outboxMapper.insert(verifyEventProducer.newPendingRow(
                Verdict.fromCode(result.getVerdict()), result.getRecordId(), userId));
        return true;
    }

    /**
     * 申诉终态、对外有效 verdict 和待发行事件同事务提交。
     *
     * @return appeal 更新影响行数（0 = 并发冲突）
     */
    @Transactional(rollbackFor = Exception.class)
    public int updateAppealAndEvent(Long appealId, Integer fromStatus, Integer toStatus,
                                    String operator, String recheckResult,
                                    Verdict verdict, Long recordId, Long userId) {
        int rows = appealMapper.updateStatus(appealId, fromStatus, toStatus, operator, recheckResult);
        if (rows == 0) {
            return 0;
        }
        if (verificationResultMapper.updateAppealVerdict(recordId, verdict.getCode()) == 0) {
            // 驳回复核可能未改变原 verdict，按实际变更行数计数的连接也会返回 0。
            VerificationResult result = verificationResultMapper.selectById(recordId);
            if (result == null || !Integer.valueOf(verdict.getCode()).equals(result.getVerdict())) {
                throw new BizException(ResultCode.RECORD_STATUS_INVALID, "记录缺少可复核的初判结果");
            }
        }
        outboxMapper.insert(verifyEventProducer.newPendingRow(verdict, recordId, userId));
        return rows;
    }
}
