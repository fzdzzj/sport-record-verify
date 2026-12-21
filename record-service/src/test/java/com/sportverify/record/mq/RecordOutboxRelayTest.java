package com.sportverify.record.mq;

import com.sportverify.api.event.RecordVerifyEvents;
import com.sportverify.record.entity.RecordOutboxEntry;
import com.sportverify.record.mapper.RecordOutboxMapper;
import com.sportverify.record.service.ClubDistanceSettleService;
import com.sportverify.record.service.RecordAppealAcceptance;
import com.sportverify.record.service.RecordOutbox;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class RecordOutboxRelayTest {
    private final RecordOutboxMapper mapper = mock(RecordOutboxMapper.class);
    private final RecordEventProducer producer = mock(RecordEventProducer.class);
    private final RecordAppealAcceptance appeals = mock(RecordAppealAcceptance.class);
    private final RecordOutboxRelay relay = new RecordOutboxRelay(mapper, producer,
            mock(ClubDistanceSettleService.class), appeals);

    @Test
    void failedDeliveryDefersSameIdAndDoesNotBlockNextRow() throws Exception {
        RecordOutboxEntry failed = submission("first", 0);
        RecordOutboxEntry later = submission("second", 0);
        when(mapper.selectDue(anyInt())).thenReturn(List.of(failed, later));
        when(mapper.claim("first", 0)).thenReturn(1);
        when(mapper.claim("second", 0)).thenReturn(1);
        doThrow(new IllegalStateException("broker unavailable")).when(producer).publishOutbox(failed);

        relay.relay();

        verify(mapper).defer("first", 1, 2);
        verify(mapper, never()).markSent("first", 1);
        verify(producer).publishOutbox(later);
        verify(mapper).markSent("second", 1);
    }

    @Test
    void competingWorkerAndExhaustedEntryDoNotPublish() throws Exception {
        RecordOutboxEntry claimedElsewhere = submission("claimed", 4);
        RecordOutboxEntry exhausted = submission("exhausted", 16);
        when(mapper.selectDue(anyInt())).thenReturn(List.of(claimedElsewhere, exhausted));
        when(mapper.claim("exhausted", 16)).thenReturn(1);

        relay.relay();

        verify(producer, never()).publishOutbox(claimedElsewhere);
        verify(producer, never()).publishOutbox(exhausted);
        verify(mapper).markExhausted("exhausted", 17);
    }

    @Test
    void appealCreationRetryUsesSameDurableRow() {
        RecordOutboxEntry entry = submission("appeal", 0);
        entry.setRecordId(7L);
        entry.setEventType(RecordOutbox.APPEAL_CREATE);
        when(mapper.selectDue(anyInt())).thenReturn(List.of(entry));
        when(mapper.claim("appeal", 0)).thenReturn(1);
        when(mapper.claim("appeal", 1)).thenReturn(1);
        doThrow(new IllegalStateException("verify unavailable")).doNothing().when(appeals).dispatchFromOutbox(7L);

        relay.relay();
        verify(mapper).defer("appeal", 1, 2);
        verify(mapper, never()).markSent("appeal", 1);

        entry.setAttempts(1);
        relay.relay();
        verify(mapper).markSent("appeal", 2);
    }

    private RecordOutboxEntry submission(String id, int attempts) {
        RecordOutboxEntry entry = new RecordOutboxEntry();
        entry.setEventId(id);
        entry.setEventType(RecordVerifyEvents.EVENT_SUBMITTED);
        entry.setAttempts(attempts);
        return entry;
    }
}
