package com.sportverify.record.mq;

import com.sportverify.record.entity.RecordOutboxEntry;
import com.sportverify.record.mapper.RecordOutboxMapper;
import com.sportverify.record.service.ClubDistanceSettleService;
import com.sportverify.record.service.RecordAppealAcceptance;
import com.sportverify.record.service.RecordOutbox;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/** 在事务外领取并发送消息。租约到期后其他实例可以接管未完成的投递。 */
@Slf4j
@Component
@RequiredArgsConstructor
public class RecordOutboxRelay {
    private static final int MAX_ATTEMPTS = 16;
    private static final int BATCH_SIZE = 100;

    private final RecordOutboxMapper mapper;
    private final RecordEventProducer producer;
    private final ClubDistanceSettleService clubDistanceSettleService;
    private final RecordAppealAcceptance recordAppeals;

    @Scheduled(fixedDelayString = "${record.outbox.relay-interval-ms:500}", initialDelay = 5000)
    public void relay() {
        for (RecordOutboxEntry entry : mapper.selectDue(BATCH_SIZE)) {
            try {
                deliver(entry);
            } catch (Exception e) {
                // 保留已有租约，后续可接管。单条失败不能阻断本批其余记录。
                log.warn("记录待投递事件处理失败，eventId={}", entry.getEventId(), e);
            }
        }
    }

    private void deliver(RecordOutboxEntry entry) throws Exception {
        String id = entry.getEventId();
        int previousAttempts = entry.getAttempts();
        if (mapper.claim(id, previousAttempts) != 1) {
            return;
        }
        int attempt = previousAttempts + 1;
        if (previousAttempts >= MAX_ATTEMPTS) {
            if (mapper.markExhausted(id, attempt) == 1) {
                log.error("记录待投递事件重试耗尽，eventId={}, recordId={}", id, entry.getRecordId());
            }
            return;
        }
        try {
            if (RecordOutbox.CLUB_SETTLEMENT.equals(entry.getEventType())) {
                clubDistanceSettleService.settleFromOutbox(entry.getRecordId(), entry.getRecordStatus());
            } else if (RecordOutbox.APPEAL_CREATE.equals(entry.getEventType())) {
                recordAppeals.dispatchFromOutbox(entry.getRecordId());
            } else {
                producer.publishOutbox(entry);
            }
        } catch (Exception e) {
            mapper.defer(id, attempt, Math.min(300, 1 << Math.min(attempt, 9)));
            throw e;
        }
        mapper.markSent(id, attempt);
    }
}
