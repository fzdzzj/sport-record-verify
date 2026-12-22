package com.sportverify.leaderboard.service;

import com.sportverify.api.record.RecordApi;
import com.sportverify.api.record.dto.LeaderboardRecordSource;
import com.sportverify.common.result.Result;
import com.sportverify.leaderboard.mapper.LeaderboardSourceMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.SimpleTransactionStatus;

import java.math.BigDecimal;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** Verifies the versioned source refresh no longer needs a locking read on the local snapshot. */
class LeaderboardSourceSyncTest {

    private RecordApi recordApi;
    private LeaderboardSourceMapper mapper;
    private LeaderboardSourceSync sync;

    @BeforeEach
    void setUp() {
        recordApi = mock(RecordApi.class);
        mapper = mock(LeaderboardSourceMapper.class);
        PlatformTransactionManager transactionManager = mock(PlatformTransactionManager.class);
        when(transactionManager.getTransaction(any(TransactionDefinition.class)))
                .thenReturn(new SimpleTransactionStatus());
        sync = new LeaderboardSourceSync(recordApi, mapper, transactionManager, true);
    }

    @Test
    void refreshPublicSourceSavesSnapshotAndClubWithoutLockingRead() {
        LeaderboardRecordSource source = source(2, 0, 7L);
        when(recordApi.leaderboardSource(10L)).thenReturn(Result.success(source));
        when(mapper.currentVersion(10L)).thenReturn(null);

        sync.refresh(10L, 1);

        verify(mapper).saveRecord(source);
        verify(mapper).saveClub(source);
        verify(mapper, never()).deleteClub(10L);
    }

    @Test
    void refreshPrivateSourceDeletesClubProjection() {
        LeaderboardRecordSource source = source(3, 2, 7L);
        when(recordApi.leaderboardSource(10L)).thenReturn(Result.success(source));
        when(mapper.currentVersion(10L)).thenReturn(2);

        sync.refresh(10L, 3);

        verify(mapper).saveRecord(source);
        verify(mapper).deleteClub(10L);
        verify(mapper, never()).saveClub(any());
    }

    @Test
    void refreshMissingSourceWritesVersionedTombstoneAndDeletesClub() {
        when(recordApi.leaderboardSource(10L)).thenReturn(Result.success(null));
        when(mapper.currentVersion(10L)).thenReturn(4);

        sync.refresh(10L, 1);

        verify(mapper).saveRecord(argThat(source -> source.getId() == 10L
                && source.getVersion() == 4 && source.getStatus() == null));
        verify(mapper).deleteClub(10L);
    }

    @Test
    void refreshDoesNotOverwriteNewerLocalSnapshot() {
        LeaderboardRecordSource source = source(4, 0, 7L);
        when(recordApi.leaderboardSource(10L)).thenReturn(Result.success(source));
        when(mapper.currentVersion(10L)).thenReturn(5);

        sync.refresh(10L, 4);

        verify(mapper, never()).saveRecord(any());
        verify(mapper, never()).saveClub(any());
    }

    @Test
    void refreshRejectsSourceOlderThanEventVersion() {
        LeaderboardRecordSource source = source(2, 0, 7L);
        when(recordApi.leaderboardSource(10L)).thenReturn(Result.success(source));

        assertThrows(IllegalStateException.class, () -> sync.refresh(10L, 3));

        verify(mapper, never()).saveRecord(any());
    }

    private static LeaderboardRecordSource source(int version, int visibility, Long clubId) {
        LeaderboardRecordSource source = new LeaderboardRecordSource();
        source.setId(10L);
        source.setUserId(100L);
        source.setStatus(2);
        source.setVersion(version);
        source.setVisibility(visibility);
        source.setSportType(1);
        source.setDistance(new BigDecimal("3.00"));
        source.setVerifiedDistanceKm(new BigDecimal("3.00"));
        source.setValidCoverageRatio(new BigDecimal("1.0000"));
        source.setClubId(clubId);
        source.setClubStatus(1);
        source.setClubDistanceMeters(new BigDecimal("3000.00"));
        return source;
    }
}
