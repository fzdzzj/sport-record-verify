package com.sportverify.leaderboard.service;

import com.sportverify.api.leaderboard.dto.RecordSegmentResultsDTO;
import com.sportverify.api.mapmatch.SegmentMatchApi;
import com.sportverify.api.mapmatch.dto.SegmentDTO;
import com.sportverify.api.record.RecordApi;
import com.sportverify.api.record.RecordStatus;
import com.sportverify.api.record.RecordVisibility;
import com.sportverify.api.record.dto.LeaderboardRecordSource;
import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.Result;
import com.sportverify.common.result.ResultCode;
import com.sportverify.leaderboard.mapper.SegmentEffortMapper;
import com.sportverify.leaderboard.mapper.SegmentEffortMapper.JobState;
import com.sportverify.leaderboard.mapper.SegmentEffortMapper.SegmentResultRow;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * 记录赛段成绩读取：服务端资格、待核验、当前版本隔离与版本展示字段。
 */
class RecordSegmentResultServiceTest {

    private static final long RECORD_ID = 42L;
    private static final long OWNER_ID = 100L;

    private RecordApi recordApi;
    private SegmentMatchApi segmentApi;
    private SegmentEffortMapper mapper;
    private LeaderboardSourceSync sourceSync;
    private RecordSegmentResultService service;

    @BeforeEach
    void setUp() {
        recordApi = mock(RecordApi.class);
        segmentApi = mock(SegmentMatchApi.class);
        mapper = mock(SegmentEffortMapper.class);
        sourceSync = mock(LeaderboardSourceSync.class);
        service = new RecordSegmentResultService(recordApi, segmentApi, mapper, sourceSync);
    }

    private static LeaderboardRecordSource record(int version, int status, int visibility) {
        LeaderboardRecordSource source = new LeaderboardRecordSource();
        source.setId(RECORD_ID);
        source.setUserId(OWNER_ID);
        source.setVersion(version);
        source.setStatus(status);
        source.setVisibility(visibility);
        source.setSportType(1);
        source.setVerifiedDistanceKm(new BigDecimal("3.50"));
        source.setValidCoverageRatio(new BigDecimal("0.9500"));
        return source;
    }

    private void givenRecord(LeaderboardRecordSource source) {
        when(recordApi.leaderboardSource(RECORD_ID)).thenReturn(Result.success(source));
    }

    private void givenProjectionEnabled() {
        when(sourceSync.enabled()).thenReturn(true);
    }

    @Test
    void verified_returnsCurrentVersionResultsWithNamesAndVersions() {
        givenProjectionEnabled();
        givenRecord(record(5, RecordStatus.PASSED.getCode(), RecordVisibility.PUBLIC.getCode()));
        when(mapper.jobState(RECORD_ID)).thenReturn(new JobState(RECORD_ID, 5, 5));
        when(mapper.effortsForRecord(RECORD_ID, 5)).thenReturn(List.of(
                new SegmentResultRow(11L, 2L, 1200.0, 300L),
                new SegmentResultRow(12L, 3L, 2000.0, 420L)));
        SegmentDTO first = new SegmentDTO();
        first.setName("滨江冲刺段");
        when(segmentApi.segment(11L)).thenReturn(Result.success(first));
        when(segmentApi.currentVersion(11L)).thenReturn(Result.success(3L));
        SegmentDTO second = new SegmentDTO();
        second.setName("世纪公园段");
        when(segmentApi.segment(12L)).thenReturn(Result.success(second));
        when(segmentApi.currentVersion(12L)).thenReturn(Result.success(3L));

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_VERIFIED, view.getStatus());
        assertTrue(view.getEligible());
        assertFalse(view.getPending());
        assertEquals(5, view.getRecordVersion());
        assertNull(view.getIneligibleReason());
        assertEquals(2, view.getSegments().size());
        RecordSegmentResultsDTO.SegmentResult firstItem = view.getSegments().get(0);
        assertEquals(11L, firstItem.getSegmentId());
        assertEquals("滨江冲刺段", firstItem.getSegmentName());
        assertEquals(2L, firstItem.getSegmentVersion());
        assertEquals(3L, firstItem.getCurrentSegmentVersion());
        assertEquals(300L, firstItem.getElapsedSeconds());
        assertEquals(1200.0, firstItem.getSegmentLengthMeters());
        verify(mapper).effortsForRecord(RECORD_ID, 5);
    }

    @Test
    void pending_whenCurrentVersionJobNotCompleted_exposesNoStaleResult() {
        givenProjectionEnabled();
        givenRecord(record(5, RecordStatus.PASSED.getCode(), RecordVisibility.PUBLIC.getCode()));
        when(mapper.jobState(RECORD_ID)).thenReturn(new JobState(RECORD_ID, 5, 4));

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_PENDING, view.getStatus());
        assertTrue(view.getEligible());
        assertTrue(view.getPending());
        assertTrue(view.getSegments().isEmpty());
        verify(mapper, never()).effortsForRecord(anyLong(), org.mockito.ArgumentMatchers.anyInt());
    }

    @Test
    void pending_whenJobHasNotObservedCurrentRecordVersion() {
        givenProjectionEnabled();
        givenRecord(record(6, RecordStatus.PASSED.getCode(), RecordVisibility.PUBLIC.getCode()));
        when(mapper.jobState(RECORD_ID)).thenReturn(new JobState(RECORD_ID, 5, 5));

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_PENDING, view.getStatus());
        assertTrue(view.getPending());
        verify(mapper, never()).effortsForRecord(anyLong(), org.mockito.ArgumentMatchers.anyInt());
    }

    @Test
    void pending_whenNoJobExistsYet() {
        givenProjectionEnabled();
        givenRecord(record(5, RecordStatus.PASSED.getCode(), RecordVisibility.PUBLIC.getCode()));
        when(mapper.jobState(RECORD_ID)).thenReturn(null);

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_PENDING, view.getStatus());
        assertTrue(view.getPending());
    }

    @Test
    void privateRecord_isIneligibleAndDoesNotExposeOfficialResult() {
        givenProjectionEnabled();
        givenRecord(record(5, RecordStatus.PASSED.getCode(), RecordVisibility.PRIVATE.getCode()));

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_INELIGIBLE, view.getStatus());
        assertFalse(view.getEligible());
        assertEquals(SegmentFormalEligibility.REASON_NOT_PUBLIC, view.getIneligibleReason());
        assertTrue(view.getIneligibleMessage().contains("仅自己可见"));
        assertTrue(view.getSegments().isEmpty());
        verify(mapper, never()).jobState(anyLong());
    }

    @Test
    void friendsVisibility_isIneligible() {
        givenProjectionEnabled();
        givenRecord(record(5, RecordStatus.PASSED.getCode(), RecordVisibility.FRIENDS.getCode()));

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_INELIGIBLE, view.getStatus());
        assertEquals(SegmentFormalEligibility.REASON_NOT_PUBLIC, view.getIneligibleReason());
        assertTrue(view.getIneligibleMessage().contains("好友可见"));
    }

    @Test
    void rejectedOrReconfirmedAfterAppeal_isIneligible() {
        givenProjectionEnabled();
        givenRecord(record(8, RecordStatus.RE_CONFIRMED.getCode(), RecordVisibility.PUBLIC.getCode()));

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_INELIGIBLE, view.getStatus());
        assertEquals(SegmentFormalEligibility.REASON_STATUS_NOT_PASSED, view.getIneligibleReason());
        assertTrue(view.getIneligibleMessage().contains("终审"));
        verify(mapper, never()).effortsForRecord(anyLong(), org.mockito.ArgumentMatchers.anyInt());
    }

    @Test
    void verifyingRecord_isIneligibleWithInProgressMessage() {
        givenProjectionEnabled();
        givenRecord(record(8, RecordStatus.VERIFYING.getCode(), RecordVisibility.PUBLIC.getCode()));

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_INELIGIBLE, view.getStatus());
        assertEquals(SegmentFormalEligibility.REASON_STATUS_NOT_PASSED, view.getIneligibleReason());
        assertTrue(view.getIneligibleMessage().contains("尚未通过"));
    }

    @Test
    void rePassedAfterAppeal_regainsEligibilityAndUsesCurrentVersion() {
        givenProjectionEnabled();
        givenRecord(record(8, RecordStatus.RE_PASSED.getCode(), RecordVisibility.PUBLIC.getCode()));
        when(mapper.jobState(RECORD_ID)).thenReturn(new JobState(RECORD_ID, 8, 8));
        when(mapper.effortsForRecord(RECORD_ID, 8)).thenReturn(List.of());

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_VERIFIED, view.getStatus());
        assertTrue(view.getEligible());
        assertTrue(view.getSegments().isEmpty(), "已核验但未命中赛段时结果列表为空");
    }

    @Test
    void coverageBelowThreshold_isIneligible() {
        givenProjectionEnabled();
        LeaderboardRecordSource source = record(5, RecordStatus.PASSED.getCode(), RecordVisibility.PUBLIC.getCode());
        source.setValidCoverageRatio(new BigDecimal("0.7999"));
        givenRecord(source);

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_INELIGIBLE, view.getStatus());
        assertEquals(SegmentFormalEligibility.REASON_INSUFFICIENT_COVERAGE, view.getIneligibleReason());
        assertTrue(view.getIneligibleMessage().contains("80%"));
    }

    @Test
    void zeroOrMissingVerifiedDistance_isIneligible() {
        givenProjectionEnabled();
        LeaderboardRecordSource source = record(5, RecordStatus.PASSED.getCode(), RecordVisibility.PUBLIC.getCode());
        source.setVerifiedDistanceKm(BigDecimal.ZERO);
        givenRecord(source);

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_INELIGIBLE, view.getStatus());
        assertEquals(SegmentFormalEligibility.REASON_NO_VERIFIED_DISTANCE, view.getIneligibleReason());
    }

    @Test
    void projectionDisabled_returnsDisabledWithoutClaimingVerified() {
        givenProjectionEnabled();
        when(sourceSync.enabled()).thenReturn(false);
        givenRecord(record(5, RecordStatus.PASSED.getCode(), RecordVisibility.PUBLIC.getCode()));

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_DISABLED, view.getStatus());
        assertFalse(view.getPending());
        assertTrue(view.getSegments().isEmpty());
        verify(mapper, never()).jobState(anyLong());
    }

    @Test
    void nonOwner_isForbiddenEvenWhenRecordExists() {
        givenRecord(record(5, RecordStatus.PASSED.getCode(), RecordVisibility.PUBLIC.getCode()));

        BizException error = assertThrows(BizException.class,
                () -> service.recordResults(RECORD_ID, OWNER_ID + 1));

        assertEquals(ResultCode.FORBIDDEN.getCode(), error.getCode());
    }

    @Test
    void missingOrDeletedRecord_isNotFound() {
        when(recordApi.leaderboardSource(RECORD_ID)).thenReturn(Result.success(null));

        BizException error = assertThrows(BizException.class,
                () -> service.recordResults(RECORD_ID, OWNER_ID));

        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), error.getCode());
    }

    @Test
    void metadataLookupFailure_keepsVerifiedTimeWithNullPresentationFields() {
        givenProjectionEnabled();
        givenRecord(record(5, RecordStatus.PASSED.getCode(), RecordVisibility.PUBLIC.getCode()));
        when(mapper.jobState(RECORD_ID)).thenReturn(new JobState(RECORD_ID, 5, 5));
        when(mapper.effortsForRecord(RECORD_ID, 5)).thenReturn(List.of(
                new SegmentResultRow(11L, 2L, 1200.0, 300L)));
        when(segmentApi.segment(11L)).thenThrow(new IllegalStateException("mapmatch down"));
        when(segmentApi.currentVersion(11L)).thenThrow(new IllegalStateException("mapmatch down"));

        RecordSegmentResultsDTO view = service.recordResults(RECORD_ID, OWNER_ID);

        assertEquals(RecordSegmentResultsDTO.STATUS_VERIFIED, view.getStatus());
        assertEquals(1, view.getSegments().size());
        assertEquals(300L, view.getSegments().get(0).getElapsedSeconds());
        assertNull(view.getSegments().get(0).getSegmentName());
        assertNull(view.getSegments().get(0).getCurrentSegmentVersion());
    }
}
