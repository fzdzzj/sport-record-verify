package com.sportverify.verify.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import com.github.benmanes.caffeine.cache.Cache;
import com.sportverify.api.record.RecordApi;
import com.sportverify.api.record.RecordStatus;
import com.sportverify.api.record.SportType;
import com.sportverify.api.record.dto.SportRecordDTO;
import com.sportverify.api.record.dto.StatusCallbackDTO;
import com.sportverify.api.verify.AppealStatus;
import com.sportverify.api.verify.RecordQueryStatus;
import com.sportverify.api.verify.Verdict;
import com.sportverify.api.verify.dto.AppealCaseDTO;
import com.sportverify.api.verify.dto.AppealDTO;
import com.sportverify.api.verify.dto.AppealReviewDTO;
import com.sportverify.api.verify.dto.VerificationResultDTO;
import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.Result;
import com.sportverify.common.result.ResultCode;
import com.sportverify.verify.algorithm.VerifyEngine;
import com.sportverify.verify.entity.Appeal;
import com.sportverify.verify.entity.VerificationResult;
import com.sportverify.verify.entity.VerifyEventOutbox;
import com.sportverify.verify.mapper.AppealMapper;
import com.sportverify.verify.mapper.VerificationResultMapper;
import com.sportverify.verify.mapper.VerifyEventOutboxMapper;
import com.sportverify.verify.mq.VerifyEventProducer;
import org.apache.rocketmq.spring.core.RocketMQTemplate;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.time.LocalDateTime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class VerifyServiceDecisionViewTest {

    private VerificationResultMapper verificationResultMapper;
    private AppealMapper appealMapper;
    private VerifyEventOutboxMapper outboxMapper;
    private RecordApi recordApi;
    private VerifyService service;

    @BeforeEach
    @SuppressWarnings("unchecked")
    void setUp() {
        verificationResultMapper = mock(VerificationResultMapper.class);
        appealMapper = mock(AppealMapper.class);
        outboxMapper = mock(VerifyEventOutboxMapper.class);
        recordApi = mock(RecordApi.class);
        RocketMQTemplate rocketMQTemplate = mock(RocketMQTemplate.class);
        ObjectMapper payloadMapper = new ObjectMapper().registerModule(new JavaTimeModule());
        VerifyOutboxService outboxService = new VerifyOutboxService(verificationResultMapper, appealMapper,
                outboxMapper, new VerifyEventProducer(rocketMQTemplate, payloadMapper));
        service = new VerifyService(mock(VerifyEngine.class), verificationResultMapper, appealMapper,
                recordApi, outboxService, mock(RuleVersionService.class),
                mock(Cache.class), new ObjectMapper());
    }

    @Test
    void verificationViewKeepsInitialRejectedVerdictAndPlainReasonsAfterRePass() {
        VerificationResult row = new VerificationResult();
        row.setRecordId(5L);
        row.setVerdict(Verdict.PASSED.getCode());
        row.setScore(70);
        row.setRuleHits("{\"verdict\":\"REJECTED\",\"hits\":["
                + "{\"rule\":\"R1_SPEED\",\"level\":\"HARD\",\"detail\":\"internal-18.5m/s\"}]}");
        row.setCheckedAt(LocalDateTime.now());
        when(verificationResultMapper.selectById(5L)).thenReturn(row);

        VerificationResultDTO dto = service.getVerificationResult(5L);

        assertEquals(Verdict.PASSED.getCode(), dto.getVerdict());
        assertEquals(Verdict.REJECTED.getCode(), dto.getInitialVerdict());
        assertEquals(1, dto.getDecisionReasons().size());
        assertEquals("移动速度超出合理范围", dto.getDecisionReasons().get(0).getTitle());
        assertEquals(row.getRuleHits(), dto.getRuleHits());
    }

    @Test
    void verificationViewKeepsBusinessReasonAlongsideInitialVerdictAndPlainReasons() {
        VerificationResult row = new VerificationResult();
        row.setRecordId(6L);
        row.setVerdict(Verdict.PASSED.getCode());
        row.setBusinessReasonCode("TRACK_QUALITY_INSUFFICIENT");
        row.setScore(70);
        row.setRuleHits("{\"verdict\":\"REJECTED\",\"hits\":["
                + "{\"rule\":\"R2_ACCEL\",\"level\":\"SOFT\",\"detail\":\"internal-10.2m/s2\"}]}");
        row.setCheckedAt(LocalDateTime.now());
        when(verificationResultMapper.selectById(6L)).thenReturn(row);

        VerificationResultDTO dto = service.getVerificationResult(6L);

        assertEquals(Verdict.PASSED.getCode(), dto.getVerdict());
        assertEquals(Verdict.REJECTED.getCode(), dto.getInitialVerdict());
        assertEquals("TRACK_QUALITY_INSUFFICIENT", dto.getBusinessReasonCode());
        assertEquals("轨迹质量不足", dto.getBusinessReasonLabel());
        assertEquals(1, dto.getDecisionReasons().size());
        assertEquals("R2_ACCEL", dto.getDecisionReasons().get(0).getRule());
        assertEquals(row.getRuleHits(), dto.getRuleHits());
    }

    @Test
    void appealByRecordReturnsPersistedReasonAndFinalReason() {
        Appeal appeal = appeal(AppealStatus.RE_PASSED.getCode());
        appeal.setReason("当时设备记录正常");
        appeal.setRecheckResult("复核轨迹后确认有效");
        appeal.setReviewedAt(LocalDateTime.now());
        when(appealMapper.selectOne(any())).thenReturn(appeal);

        AppealDTO dto = service.getAppealByRecordId(5L);

        assertEquals(9L, dto.getId());
        assertEquals("当时设备记录正常", dto.getReason());
        assertEquals("复核轨迹后确认有效", dto.getRecheckResult());
        assertNotNull(dto.getReviewedAt());
    }

    @Test
    void appealCaseReturnsRawEvidenceAppealAndRecordTogether() {
        Appeal appeal = appeal(AppealStatus.PENDING.getCode());
        appeal.setReason("请复核");
        when(appealMapper.selectById(9L)).thenReturn(appeal);
        VerificationResult row = new VerificationResult();
        row.setRecordId(5L);
        row.setVerdict(Verdict.REJECTED.getCode());
        row.setRuleHits("{\"verdict\":\"REJECTED\",\"hits\":[{\"rule\":\"R3_STAY\","
                + "\"level\":\"HARD\",\"detail\":\"raw-detail\"}]}");
        when(verificationResultMapper.selectById(5L)).thenReturn(row);
        SportRecordDTO record = new SportRecordDTO();
        record.setId(5L);
        record.setStatus(RecordStatus.APPEALING.getCode());
        record.setSportType(SportType.RUNNING.getCode());
        record.setDistance(new BigDecimal("5.00"));
        when(recordApi.getRecord(5L)).thenReturn(Result.success(record));

        AppealCaseDTO dto = service.getAppealCase(9L);

        assertEquals("请复核", dto.getAppeal().getReason());
        assertEquals(Verdict.REJECTED.getCode(), dto.getVerification().getVerdict());
        assertTrue(dto.getVerification().getRuleHits().contains("raw-detail"));
        assertEquals(1, dto.getVerification().getDecisionReasons().size());
        assertEquals(5L, dto.getRecord().getId());
        assertEquals(RecordQueryStatus.AVAILABLE, dto.getRecordQueryStatus());
    }

    @Test
    void appealCaseMarksRecordUnavailableAndKeepsPendingAppealEvidence() {
        Appeal appeal = appeal(AppealStatus.PENDING.getCode());
        appeal.setReason("请复核");
        when(appealMapper.selectById(9L)).thenReturn(appeal);
        VerificationResult row = new VerificationResult();
        row.setRecordId(5L);
        row.setVerdict(Verdict.REJECTED.getCode());
        row.setRuleHits("{\"verdict\":\"REJECTED\",\"hits\":[{\"rule\":\"R3_STAY\","
                + "\"level\":\"HARD\",\"detail\":\"raw-detail\"}]}");
        when(verificationResultMapper.selectById(5L)).thenReturn(row);
        when(recordApi.getRecord(5L)).thenThrow(new RuntimeException("record-service unavailable"));

        AppealCaseDTO dto = service.getAppealCase(9L);

        assertEquals(RecordQueryStatus.UNAVAILABLE, dto.getRecordQueryStatus());
        assertNull(dto.getRecord());
        assertEquals("请复核", dto.getAppeal().getReason());
        assertEquals(AppealStatus.PENDING.getCode(), dto.getAppeal().getStatus());
        assertEquals(Verdict.REJECTED.getCode(), dto.getVerification().getVerdict());
        assertTrue(dto.getVerification().getRuleHits().contains("raw-detail"));
        assertEquals(1, dto.getVerification().getDecisionReasons().size());
    }

    @Test
    void appealCaseMarksRecordUnavailableWhenFinalAppealRecordCannotBeRead() {
        Appeal appeal = appeal(AppealStatus.RE_PASSED.getCode());
        appeal.setRecheckResult("复核通过");
        when(appealMapper.selectById(9L)).thenReturn(appeal);
        VerificationResult row = new VerificationResult();
        row.setRecordId(5L);
        row.setVerdict(Verdict.PASSED.getCode());
        row.setRuleHits("{\"verdict\":\"REJECTED\",\"hits\":[]}");
        when(verificationResultMapper.selectById(5L)).thenReturn(row);
        when(recordApi.getRecord(5L)).thenReturn(Result.failure(ResultCode.RECORD_NOT_FOUND));

        AppealCaseDTO dto = service.getAppealCase(9L);

        assertEquals(RecordQueryStatus.UNAVAILABLE, dto.getRecordQueryStatus());
        assertNull(dto.getRecord());
        assertEquals(AppealStatus.RE_PASSED.getCode(), dto.getAppeal().getStatus());
        assertEquals("复核通过", dto.getAppeal().getRecheckResult());
        assertEquals(1, dto.getVerification().getDecisionReasons().size());
    }

    @Test
    void reviewAppealStillRejectsWhenRecordServiceUnavailable() {
        Appeal appeal = appeal(AppealStatus.PENDING.getCode());
        when(appealMapper.selectById(9L)).thenReturn(appeal);
        when(recordApi.getRecord(5L)).thenReturn(null);
        AppealReviewDTO review = new AppealReviewDTO();
        review.setPass(true);
        review.setOperator("reviewer-form-value");
        review.setRecheckResult("复核通过");

        BizException error = assertThrows(BizException.class, () -> service.reviewAppeal(9L, review));

        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), error.getCode());
        verify(appealMapper, never()).updateStatus(eq(9L), eq(0), eq(1), any(), any());
        verifyNoInteractions(outboxMapper);
    }

    @Test
    void reviewRecordsReviewedAtAndKeepsFinalReason() {
        Appeal appeal = appeal(AppealStatus.PENDING.getCode());
        when(appealMapper.selectById(9L)).thenReturn(appeal);
        when(appealMapper.updateStatus(eq(9L), eq(AppealStatus.PENDING.getCode()),
                eq(AppealStatus.RE_PASSED.getCode()), eq("admin"), eq("复核通过"))).thenReturn(1);
        when(verificationResultMapper.updateAppealVerdict(eq(5L), eq(Verdict.PASSED.getCode()))).thenReturn(1);
        SportRecordDTO record = new SportRecordDTO();
        record.setId(5L);
        record.setStatus(RecordStatus.APPEALING.getCode());
        record.setVersion(1);
        when(recordApi.getRecord(5L)).thenReturn(Result.success(record));
        when(recordApi.statusCallback(eq(5L), any(StatusCallbackDTO.class))).thenReturn(Result.success());
        when(outboxMapper.insert(any(VerifyEventOutbox.class))).thenReturn(1);
        AppealReviewDTO review = new AppealReviewDTO();
        review.setPass(true);
        review.setOperator("admin");
        review.setRecheckResult("复核通过");

        AppealDTO dto = service.reviewAppeal(9L, review);

        assertEquals(AppealStatus.RE_PASSED.getCode(), dto.getStatus());
        assertEquals("复核通过", dto.getRecheckResult());
        assertNotNull(dto.getReviewedAt());
        assertTrue(dto.getReviewedAt().isBefore(LocalDateTime.now().plusSeconds(1)));
        assertEquals("admin", dto.getOperator()); // 管理端案件视图保留复核操作人
    }

    private Appeal appeal(int status) {
        Appeal appeal = new Appeal();
        appeal.setId(9L);
        appeal.setRecordId(5L);
        appeal.setUserId(100L);
        appeal.setStatus(status);
        return appeal;
    }
}
