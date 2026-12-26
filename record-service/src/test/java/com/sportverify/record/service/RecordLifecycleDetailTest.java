package com.sportverify.record.service;

import com.baomidou.mybatisplus.core.MybatisConfiguration;
import com.baomidou.mybatisplus.core.metadata.TableInfoHelper;
import com.sportverify.api.leaderboard.LeaderboardApi;
import com.sportverify.api.leaderboard.dto.LeaderboardContributionDTO;
import com.sportverify.api.record.LeaderboardContributionState;
import com.sportverify.api.record.RecordStatus;
import com.sportverify.api.record.dto.SportRecordDTO;
import com.sportverify.api.user.UserApi;
import com.sportverify.api.verify.AppealStatus;
import com.sportverify.api.verify.VerifyApi;
import com.sportverify.api.verify.dto.AppealDTO;
import com.sportverify.api.verify.dto.VerificationResultDTO;
import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.Result;
import com.sportverify.record.entity.SportRecord;
import com.sportverify.record.mapper.SportRecordMapper;
import com.sportverify.record.mapper.TrackPointArchiveMapper;
import com.sportverify.record.mapper.TrackPointMapper;
import org.apache.ibatis.builder.MapperBuilderAssistant;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class RecordLifecycleDetailTest {

    private SportRecordMapper sportRecordMapper;
    private TrackPointMapper trackPointMapper;
    private TrackPointArchiveMapper trackPointArchiveMapper;
    private RecordOutbox recordOutbox;
    private VerifyApi verifyApi;
    private UserApi userApi;
    private LeaderboardApi leaderboardApi;
    private SportRecordService service;

    @BeforeEach
    void setUp() {
        sportRecordMapper = mock(SportRecordMapper.class);
        trackPointMapper = mock(TrackPointMapper.class);
        trackPointArchiveMapper = mock(TrackPointArchiveMapper.class);
        recordOutbox = mock(RecordOutbox.class);
        verifyApi = mock(VerifyApi.class);
        userApi = mock(UserApi.class);
        leaderboardApi = mock(LeaderboardApi.class);
        service = new SportRecordService(sportRecordMapper, trackPointMapper, trackPointArchiveMapper,
                recordOutbox, verifyApi, userApi);
        service.setLeaderboardApi(leaderboardApi);
    }

    @Test
    void detailSeparatesDecisionAppealAndCreditedContribution() {
        SportRecord record = record(42L, RecordStatus.PASSED.getCode(), 0, "8.00");
        when(sportRecordMapper.selectById(42L)).thenReturn(record);
        VerificationResultDTO verification = new VerificationResultDTO();
        verification.setRecordId(42L);
        verification.setVerdict(1);
        verification.setInitialVerdict(1);
        when(verifyApi.getVerificationResult(42L)).thenReturn(Result.success(verification));
        when(verifyApi.getAppealByRecordId(42L)).thenReturn(Result.success(null));
        LeaderboardContributionDTO ledger = ledger(42L, 0, "8.00");
        when(leaderboardApi.getContribution(42L)).thenReturn(Result.success(ledger));

        SportRecordDTO dto = service.getRecordDetail(42L, 100L);

        assertEquals(verification, dto.getVerificationResult());
        assertNull(dto.getAppeal().getStatus());
        assertEquals(LeaderboardContributionState.CREDITED, dto.getLeaderboardContribution().getState());
        assertEquals("已计入", dto.getLeaderboardContribution().getLabel());
        assertEquals(new BigDecimal("8.00"), dto.getLeaderboardContribution().getDistance());
    }

    @Test
    void eligibleRecordWithoutLedgerRowShowsPendingCredit() {
        SportRecord record = record(42L, RecordStatus.RE_PASSED.getCode(), 0, "5.00");
        stubDecision(record, null);
        when(leaderboardApi.getContribution(42L)).thenReturn(Result.success(null));

        SportRecordDTO dto = service.getRecordDetail(42L, 100L);

        assertEquals(LeaderboardContributionState.PENDING_CREDIT,
                dto.getLeaderboardContribution().getState());
        assertEquals("待计入", dto.getLeaderboardContribution().getLabel());
    }

    @Test
    void pendingCreditUsesTheSameCoalescedMileageAsLeaderboardService() {
        SportRecord record = record(42L, RecordStatus.RE_PASSED.getCode(), 0, "10.00");
        record.setVerifiedDistanceKm(new BigDecimal("3.50"));
        stubDecision(record, null);
        when(leaderboardApi.getContribution(42L)).thenReturn(Result.success(null));

        SportRecordDTO dto = service.getRecordDetail(42L, 100L);

        assertEquals(LeaderboardContributionState.PENDING_CREDIT,
                dto.getLeaderboardContribution().getState());
        assertEquals(0, new BigDecimal("3.50").compareTo(dto.getLeaderboardContribution().getDistance()));
    }

    @Test
    void verifiedZeroDistanceOverridesPositiveSubmittedDistanceForEligibility() {
        SportRecord record = record(42L, RecordStatus.PASSED.getCode(), 0, "5.00");
        record.setVerifiedDistanceKm(BigDecimal.ZERO);
        stubDecision(record, null);
        when(leaderboardApi.getContribution(42L)).thenReturn(Result.success(null));

        SportRecordDTO dto = service.getRecordDetail(42L, 100L);

        assertEquals(LeaderboardContributionState.INELIGIBLE,
                dto.getLeaderboardContribution().getState());
        assertNull(dto.getLeaderboardContribution().getDistance());
        assertTrue(dto.getLeaderboardContribution().getMessage().contains("核定里程"));
    }

    @Test
    void finalAppealWhileRecordStatusStillAppealingShowsSyncing() {
        SportRecord record = record(42L, RecordStatus.APPEALING.getCode(), 0, "5.00");
        record.setVerifiedDistanceKm(new BigDecimal("5.00"));
        when(sportRecordMapper.selectById(42L)).thenReturn(record);
        VerificationResultDTO verification = new VerificationResultDTO();
        verification.setRecordId(42L);
        verification.setVerdict(1);
        verification.setInitialVerdict(2);
        when(verifyApi.getVerificationResult(42L)).thenReturn(Result.success(verification));
        AppealDTO appeal = new AppealDTO();
        appeal.setRecordId(42L);
        appeal.setStatus(AppealStatus.RE_PASSED.getCode());
        appeal.setRecheckResult("管理员已复核通过");
        when(verifyApi.getAppealByRecordId(42L)).thenReturn(Result.success(appeal));

        SportRecordDTO dto = service.getRecordDetail(42L, 100L);

        assertEquals(LeaderboardContributionState.SYNCING,
                dto.getLeaderboardContribution().getState());
        assertEquals("同步中", dto.getLeaderboardContribution().getLabel());
        assertTrue(dto.getLeaderboardContribution().getMessage().contains("管理员已作出终判"));
        assertTrue(dto.getLeaderboardContribution().getRetryable());
        assertNull(dto.getLeaderboardContribution().getDistance());
        verifyNoInteractions(leaderboardApi);
    }

    @Test
    void rejectedRecordWithoutContributionIsIneligible() {
        SportRecord record = record(42L, RecordStatus.REJECTED.getCode(), 0, "5.00");
        stubDecision(record, null);
        when(leaderboardApi.getContribution(42L)).thenReturn(Result.success(null));

        SportRecordDTO dto = service.getRecordDetail(42L, 100L);

        assertEquals(LeaderboardContributionState.INELIGIBLE,
                dto.getLeaderboardContribution().getState());
        assertEquals("不符合计榜条件", dto.getLeaderboardContribution().getLabel());
    }

    @Test
    void privateRecordWithRolledBackLedgerShowsWithdrawn() {
        SportRecord record = record(42L, RecordStatus.PASSED.getCode(), 2, "5.00");
        stubDecision(record, null);
        when(leaderboardApi.getContribution(42L))
                .thenReturn(Result.success(ledger(42L, 1, "5.00")));

        SportRecordDTO dto = service.getRecordDetail(42L, 100L);

        assertEquals(LeaderboardContributionState.WITHDRAWN, dto.getLeaderboardContribution().getState());
        assertEquals("已撤回", dto.getLeaderboardContribution().getLabel());
        assertTrue(dto.getLeaderboardContribution().getMessage().contains("仅自己可见"));
        assertFalse(dto.getLeaderboardContribution().getRetryable());
    }

    @Test
    void leaderboardQueryFailureIsExplicitlyUnavailableNotInferredIneligible() {
        SportRecord record = record(42L, RecordStatus.PASSED.getCode(), 0, "5.00");
        stubDecision(record, null);
        when(leaderboardApi.getContribution(42L)).thenThrow(new BizException(
                com.sportverify.common.result.ResultCode.LEADERBOARD_SERVICE_UNAVAILABLE));

        SportRecordDTO dto = service.getRecordDetail(42L, 100L);

        assertEquals(LeaderboardContributionState.UNAVAILABLE, dto.getLeaderboardContribution().getState());
        assertEquals("暂不可查", dto.getLeaderboardContribution().getLabel());
        assertTrue(dto.getLeaderboardContribution().getMessage().contains("暂不可查"));
        assertTrue(dto.getLeaderboardContribution().getRetryable());
        assertEquals(42L, dto.getId());
    }

    @Test
    void appealHistoryAfterRePassKeepsReasonsAndHidesOperatorAccount() {
        SportRecord record = record(42L, RecordStatus.RE_PASSED.getCode(), 0, "5.00");
        when(sportRecordMapper.selectById(42L)).thenReturn(record);
        AppealDTO persisted = new AppealDTO();
        persisted.setId(9L);
        persisted.setRecordId(42L);
        persisted.setUserId(100L);
        persisted.setStatus(AppealStatus.RE_PASSED.getCode());
        persisted.setReason("设备与轨迹均真实");
        persisted.setRecheckResult("复核轨迹后改判通过");
        persisted.setOperator("internal-admin");
        persisted.setCreatedAt(LocalDateTime.now().minusDays(1));
        persisted.setReviewedAt(LocalDateTime.now());
        when(verifyApi.getAppealByRecordId(42L)).thenReturn(Result.success(persisted));

        AppealDTO dto = service.getAppeal(42L, 100L);

        assertEquals(AppealStatus.RE_PASSED.getCode(), dto.getStatus());
        assertEquals("设备与轨迹均真实", dto.getReason());
        assertEquals("复核轨迹后改判通过", dto.getRecheckResult());
        assertEquals(persisted.getReviewedAt(), dto.getReviewedAt());
        assertNull(dto.getOperator());
    }

    @Test
    void strangerCannotReadAppealDetailOrTriggerVerifyQuery() {
        SportRecord record = record(42L, RecordStatus.REJECTED.getCode(), 0, "5.00");
        record.setUserId(200L);
        when(sportRecordMapper.selectById(42L)).thenReturn(record);

        BizException exception = assertThrows(BizException.class, () -> service.getAppeal(42L, 100L));

        assertEquals(com.sportverify.common.result.ResultCode.FORBIDDEN.getCode(), exception.getCode());
        verifyNoInteractions(verifyApi, leaderboardApi);
    }

    @Test
    void makingRecordPrivateRequestsBestEffortRollbackAfterCommit() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        SportRecord record = record(42L, RecordStatus.PASSED.getCode(), 0, "5.00");
        record.setVersion(0);
        when(sportRecordMapper.selectByIdForUpdate(42L)).thenReturn(record);
        when(sportRecordMapper.update(any(), any())).thenReturn(1);
        TransactionSynchronizationManager.initSynchronization();
        try {
            SportRecordDTO dto = service.updateVisibility(100L, 42L, 2);

            assertEquals(2, dto.getVisibility());
            verify(leaderboardApi, never()).rollbackContribution(42L);
            for (TransactionSynchronization synchronization
                    : TransactionSynchronizationManager.getSynchronizations()) {
                synchronization.afterCommit();
            }
            verify(leaderboardApi).rollbackContribution(42L);
        } finally {
            TransactionSynchronizationManager.clearSynchronization();
        }
    }

    private SportRecord record(Long id, int status, int visibility, String distance) {
        SportRecord record = new SportRecord();
        record.setId(id);
        record.setUserId(100L);
        record.setStatus(status);
        record.setVisibility(visibility);
        record.setDistance(new BigDecimal(distance));
        record.setSportType(1);
        return record;
    }

    private void stubDecision(SportRecord record, AppealDTO appeal) {
        when(sportRecordMapper.selectById(record.getId())).thenReturn(record);
        when(verifyApi.getVerificationResult(record.getId())).thenReturn(Result.success(new VerificationResultDTO()));
        when(verifyApi.getAppealByRecordId(record.getId())).thenReturn(Result.success(appeal));
    }

    private LeaderboardContributionDTO ledger(Long recordId, int status, String distance) {
        LeaderboardContributionDTO ledger = new LeaderboardContributionDTO();
        ledger.setRecordId(recordId);
        ledger.setUserId(100L);
        ledger.setStatus(status);
        ledger.setDistance(new BigDecimal(distance));
        return ledger;
    }
}
