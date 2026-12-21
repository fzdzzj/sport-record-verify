package com.sportverify.record.service;

import com.sportverify.api.event.RecordStatusChanged;
import com.sportverify.api.event.RecordVerifyEvents;
import com.sportverify.api.record.RecordStatus;
import com.sportverify.common.trace.TraceIds;
import com.sportverify.record.entity.RecordOutboxEntry;
import com.sportverify.record.mapper.RecordOutboxMapper;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import java.util.UUID;

/** 记录写入事务中的事件追加。 */
@Service
@RequiredArgsConstructor
@Transactional(propagation = Propagation.MANDATORY)
public class RecordOutbox {
    public static final String CLUB_SETTLEMENT = "CLUB_SETTLEMENT";
    public static final String APPEAL_CREATE = "APPEAL_CREATE";

    private final RecordOutboxMapper mapper;

    public void appendSubmission(Long recordId, Long userId) {
        append(recordId, userId, RecordVerifyEvents.EVENT_SUBMITTED, 0, null);
    }

    public void appendAppealCreation(Long recordId, Long userId, int version) {
        append(recordId, userId, APPEAL_CREATE, version, RecordStatus.APPEALING.getCode());
    }

    public void appendStatus(Long recordId, Long userId, int version, Integer status) {
        append(recordId, userId, RecordStatusChanged.TAG, version, status);
        if (status != null && (status == RecordStatus.PASSED.getCode()
                || status == RecordStatus.RE_PASSED.getCode() || status == RecordStatus.RE_CONFIRMED.getCode())) {
            append(recordId, userId, CLUB_SETTLEMENT, version, status);
        }
    }

    public void appendVisibility(Long recordId, Long userId, int version, Integer status) {
        append(recordId, userId, RecordStatusChanged.VISIBILITY_TAG, version, status);
    }

    public void appendClubContribution(Long recordId, Long userId, int version, Integer status) {
        append(recordId, userId, RecordStatusChanged.CLUB_TAG, version, status);
    }

    private void append(Long recordId, Long userId, String eventType, int version, Integer status) {
        RecordOutboxEntry entry = new RecordOutboxEntry();
        entry.setEventId(UUID.randomUUID().toString());
        entry.setRecordId(recordId);
        entry.setUserId(userId);
        entry.setEventType(eventType);
        entry.setRecordVersion(version);
        entry.setRecordStatus(status);
        entry.setTraceId(TraceIds.current());
        if (mapper.insert(entry) != 1) {
            throw new IllegalStateException("记录事件写入失败，recordId=" + recordId);
        }
    }
}
