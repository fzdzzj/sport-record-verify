package com.sportverify.record.service;

import com.sportverify.api.record.RecordStatus;
import com.sportverify.api.verify.AppealStatus;
import com.sportverify.api.verify.VerifyApi;
import com.sportverify.api.verify.dto.AppealCreateDTO;
import com.sportverify.api.verify.dto.AppealDTO;
import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.Result;
import com.sportverify.common.result.ResultCode;
import com.sportverify.record.entity.SportRecord;
import com.sportverify.record.mapper.SportRecordMapper;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.Objects;

/** 先在记录服务受理申诉，再由事务外的投递向审核服务建单。 */
@Slf4j
@Service
@RequiredArgsConstructor
public class RecordAppealAcceptance {
    private final SportRecordMapper recordMapper;
    private final RecordOutbox recordOutbox;
    private final VerifyApi verifyApi;

    @Value("${record.appeal.window-days:14}")
    private long windowDays = 14;

    @Transactional(rollbackFor = Exception.class)
    public SportRecord accept(Long id, Long caller, String reason) {
        SportRecord record = recordMapper.selectByIdForUpdate(id);
        if (record == null) {
            throw new BizException(ResultCode.RECORD_NOT_FOUND);
        }
        if (caller != null && !caller.equals(record.getUserId())) {
            throw new BizException(ResultCode.FORBIDDEN);
        }
        if (Objects.equals(record.getStatus(), RecordStatus.APPEALING.getCode())) {
            return record;
        }
        if (!Objects.equals(record.getStatus(), RecordStatus.REJECTED.getCode())) {
            throw new BizException(ResultCode.RECORD_STATUS_INVALID, "仅 REJECTED 记录可发起申诉");
        }
        if (Objects.equals(record.getArchived(), 1)) {
            throw new BizException(ResultCode.RECORD_STATUS_INVALID, "记录已归档，不支持申诉");
        }
        int targetStatus = RecordStatus.APPEALING.getCode();
        int changed = recordMapper.openAppeal(id, record.getStatus(), targetStatus, record.getVersion(),
                reason, windowDays);
        // 持有记录行锁，状态和归档标志不会并发改变。UPDATE 使用数据库时钟判定截止。
        if (changed != 1) {
            throw new BizException(ResultCode.RECORD_STATUS_INVALID, "申诉期限已截止");
        }
        int version = record.getVersion() + 1;
        recordOutbox.appendAppealCreation(id, record.getUserId(), version);
        record.setStatus(targetStatus);
        record.setVersion(version);
        record.setAppealReason(reason);
        return record;
    }

    /** 审核服务可用时沿用原响应（含建单 ID），否则回传已持久受理的申诉。 */
    public AppealDTO dispatchNow(SportRecord accepted) {
        if (accepted.getAppealReason() != null) {
            try {
                return createAppeal(accepted);
            } catch (RuntimeException e) {
                log.warn("申诉已受理，建单交由后台重试：recordId={}", accepted.getId(), e);
            }
        }
        AppealDTO response = new AppealDTO();
        response.setRecordId(accepted.getId());
        response.setUserId(accepted.getUserId());
        response.setStatus(AppealStatus.PENDING.getCode());
        response.setReason(accepted.getAppealReason());
        return response;
    }

    public void dispatchFromOutbox(Long recordId) {
        SportRecord record = recordMapper.selectById(recordId);
        // 已删除或已终判时，这条建单任务没有后续操作。
        if (record != null && Objects.equals(record.getStatus(), RecordStatus.APPEALING.getCode())) {
            createAppeal(record);
        }
    }

    private AppealDTO createAppeal(SportRecord record) {
        Result<AppealDTO> response = verifyApi.createAppeal(
                new AppealCreateDTO(record.getId(), record.getUserId(), record.getAppealReason()));
        if (response == null || response.getCode() != 0 || response.getData() == null) {
            throw new BizException(ResultCode.VERIFY_SERVICE_UNAVAILABLE,
                    "创建申诉单失败：" + (response == null ? "无响应" : response.getMessage()));
        }
        return response.getData();
    }
}
