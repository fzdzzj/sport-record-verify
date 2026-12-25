package com.sportverify.verify.service;

import com.baomidou.mybatisplus.core.MybatisConfiguration;
import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.core.metadata.TableInfoHelper;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import com.github.benmanes.caffeine.cache.Cache;
import com.sportverify.api.event.RecordVerifyEvents;
import com.sportverify.api.record.RecordStatus;
import com.sportverify.api.record.SportType;
import com.sportverify.api.record.dto.RecordWithPointsDTO;
import com.sportverify.api.record.dto.SportRecordDTO;
import com.sportverify.api.record.dto.StatusCallbackDTO;
import com.sportverify.api.record.dto.TrackPointDTO;
import com.sportverify.api.verify.AppealStatus;
import com.sportverify.api.verify.BusinessReason;
import com.sportverify.api.verify.Verdict;
import com.sportverify.api.verify.dto.AppealCreateDTO;
import com.sportverify.api.verify.dto.AppealDTO;
import com.sportverify.api.verify.dto.AppealReviewDTO;
import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.Result;
import com.sportverify.common.result.ResultCode;
import com.sportverify.verify.algorithm.VerifyEngine;
import com.sportverify.verify.algorithm.model.PreprocessResult;
import com.sportverify.verify.algorithm.model.VerdictResult;
import com.sportverify.verify.config.VerifyProperties;
import com.sportverify.verify.entity.Appeal;
import com.sportverify.verify.entity.VerificationResult;
import com.sportverify.verify.entity.VerifyEventOutbox;
import com.sportverify.verify.mapper.AppealMapper;
import com.sportverify.verify.mapper.VerificationResultMapper;
import com.sportverify.verify.mapper.VerifyEventOutboxMapper;
import com.sportverify.verify.mq.VerifyEventProducer;
import org.apache.ibatis.annotations.Delete;
import org.apache.ibatis.annotations.Update;
import org.apache.rocketmq.spring.core.RocketMQTemplate;
import org.apache.ibatis.builder.MapperBuilderAssistant;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.messaging.Message;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.nullable;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * 校验服务单元测试（判定主流程 / 校验幂等 / 终判维持拒绝与改判 / 申诉幂等）。
 *
 * <p>纯 Mockito 但**接线真实**（TASK-131）：VerifyEngine / Mapper（含 outbox）/ RecordApi /
 * RuleVersionService / 本地缓存全部 mock，{@link VerifyOutboxService} 与 {@link VerifyEventProducer}
 * 用真实对象、RocketMQTemplate mock——于是「判定链路只写 outbox 行、不直发 MQ」由
 * 「outboxMapper.insert 被调用 + rocketMQTemplate.syncSend 零调用」直接判定，
 * 而不是靠 mock 掉接线层自证。VerifyProperties 与 ObjectMapper 用真实小对象。
 * R5 熔断降级「不命中」分支已在 R5OffRoadRuleTest 覆盖，此处聚焦服务编排分支。</p>
 */
class VerifyServiceTest {

    private VerifyEngine verifyEngine;
    private VerificationResultMapper verificationResultMapper;
    private AppealMapper appealMapper;
    private VerifyEventOutboxMapper outboxMapper;
    private RocketMQTemplate rocketMQTemplate;
    private com.sportverify.api.record.RecordApi recordApi;
    private RuleVersionService ruleVersionService;
    private Cache<String, Object> caffeineCache;
    private VerifyService service;

    @BeforeEach
    @SuppressWarnings("unchecked")
    void setUp() {
        verifyEngine = mock(VerifyEngine.class);
        verificationResultMapper = mock(VerificationResultMapper.class);
        appealMapper = mock(AppealMapper.class);
        outboxMapper = mock(VerifyEventOutboxMapper.class);
        recordApi = mock(com.sportverify.api.record.RecordApi.class);
        rocketMQTemplate = mock(RocketMQTemplate.class);
        ruleVersionService = mock(RuleVersionService.class);
        caffeineCache = mock(Cache.class);
        ObjectMapper payloadMapper = new ObjectMapper().registerModule(new JavaTimeModule());
        VerifyOutboxService outboxService = new VerifyOutboxService(verificationResultMapper,
                appealMapper, outboxMapper, new VerifyEventProducer(rocketMQTemplate, payloadMapper));
        service = new VerifyService(verifyEngine, verificationResultMapper, appealMapper,
                recordApi, outboxService, ruleVersionService, caffeineCache, new ObjectMapper());
    }

    private SportRecordDTO record(Long id, Integer status, Integer sportType, Integer version) {
        SportRecordDTO r = new SportRecordDTO();
        r.setId(id);
        r.setUserId(100L);
        r.setStatus(status);
        r.setSportType(sportType);
        r.setVersion(version);
        return r;
    }

    private TrackPointDTO point() {
        TrackPointDTO p = new TrackPointDTO();
        p.setLat(new BigDecimal("31.2300"));
        p.setLng(new BigDecimal("121.4737"));
        p.setTs(1_700_000_000_000L);
        return p;
    }

    private void stubHappyVerify() {
        when(verificationResultMapper.initVerifying(1L)).thenReturn(1);
        when(verificationResultMapper.finalizeVerifying(any())).thenReturn(1);
        when(recordApi.getRecordWithPoints(1L)).thenReturn(Result.success(new RecordWithPointsDTO(
                record(1L, RecordStatus.VERIFYING.getCode(), SportType.RUNNING.getCode(), 0),
                List.of(point()))));
        when(ruleVersionService.selectRulesForUser(100L))
                .thenReturn(new RuleVersionService.Selection("test-version", new VerifyProperties()));
        when(verifyEngine.verify(any(), any(), any()))
                .thenReturn(VerdictResult.builder().verdict(Verdict.PASSED).score(70)
                        .businessReason(BusinessReason.NONE)
                        .verifiedDistanceKm(new BigDecimal("1.23"))
                        .preprocess(new PreprocessResult()).hits(List.of()).build());
        when(recordApi.statusCallback(anyLong(), any(StatusCallbackDTO.class)))
                .thenReturn(Result.success());
    }

    /** 捕获传给 outbox 的待发行行 */
    private VerifyEventOutbox captureOutboxRow() {
        ArgumentCaptor<VerifyEventOutbox> captor = ArgumentCaptor.forClass(VerifyEventOutbox.class);
        verify(outboxMapper).insert(captor.capture());
        return captor.getValue();
    }

    // ==================== 判定主流程 ====================

    /** 判定主路径：占位 → 拉轨迹 → 引擎判定 → 结果与事件行同事务落库 → 回调迁移 → 缓存 */
    @Test
    void verify_mainPath_passesAndWritesOutboxRow() {
        stubHappyVerify();

        VerdictResult result = service.verify(1L);

        assertEquals(1L, result.getRecordId());
        assertEquals(Verdict.PASSED, result.getVerdict());
        verify(verificationResultMapper).initVerifying(1L);
        ArgumentCaptor<VerificationResult> savedResult = ArgumentCaptor.forClass(VerificationResult.class);
        verify(verificationResultMapper).finalizeVerifying(savedResult.capture());
        assertEquals(new BigDecimal("1.23"), savedResult.getValue().getVerifiedDistanceKm());
        assertEquals("NONE", savedResult.getValue().getBusinessReasonCode());
        assertTrue(savedResult.getValue().getRuleHits().contains("\"businessReasonCode\":\"NONE\""));
        VerifyEventOutbox row = captureOutboxRow();
        assertEquals("PENDING", row.getStatus());
        assertEquals(RecordVerifyEvents.TOPIC, row.getTopic());
        assertEquals(RecordVerifyEvents.TAG_VERIFIED, row.getTag());
        assertTrue(row.getEventId() != null && !row.getEventId().isBlank());
        assertTrue(row.getPayload().contains(row.getEventId()), "事件体应含写入时生成的 eventId");
        ArgumentCaptor<StatusCallbackDTO> cb = ArgumentCaptor.forClass(StatusCallbackDTO.class);
        verify(recordApi).statusCallback(eq(1L), cb.capture());
        assertEquals(RecordStatus.VERIFYING.getCode(), cb.getValue().getFromStatus());
        assertEquals(RecordStatus.PASSED.getCode(), cb.getValue().getToStatus());
        assertEquals(new BigDecimal("1.23"), cb.getValue().getVerifiedDistanceKm());
        verify(caffeineCache).put(anyString(), any());
    }

    /** 判定主链路不得同步直发事件（单一出口：outbox + relay）——TASK-131 接线判别式 */
    @Test
    @SuppressWarnings("unchecked")
    void verify_mainPath_doesNotSendDirectly() {
        stubHappyVerify();

        service.verify(1L);

        verify(outboxMapper).insert(any(VerifyEventOutbox.class));
        verify(rocketMQTemplate, never()).syncSend(anyString(), any(Message.class));
    }

    /** 判定前预取改走聚合契约：getRecordWithPoints 恰 1 次；原 getRecord 恒 0 次（listPoints 契约已随 TASK-262 R6 删除） */
    @Test
    void verify_usesAggregatedFetch_neverCallsLegacyEndpoints() {
        stubHappyVerify();

        service.verify(1L);

        verify(recordApi, times(1)).getRecordWithPoints(1L);
        verify(recordApi, never()).getRecord(1L);
    }

    // ==================== TASK-262 R4 outbox 状态字面量收拢：SQL 文本等价钉守 ====================

    /**
     * R4/G15：VerifyEventOutboxMapper 六个注解 SQL 的状态字面量收拢为常量拼接后，
     * SQL 文本必须与收拢前<b>逐字等价</b>（MyBatis 注解值即最终 SQL，无运行时拼接）。
     * 既有 {@code VerifyEventOutboxMapperSqlContractTest} 钉 selectPendingBatch 资格契约，
     * 本用例钉其余五个语句的整文本等价。
     */
    @Test
    void outboxMapperSql_literalsCollapsed_textEquivalent() throws Exception {
        Class<VerifyEventOutboxMapper> mapper = VerifyEventOutboxMapper.class;

        Update markSent = mapper.getMethod("markSent", Long.class).getAnnotation(Update.class);
        assertEquals("UPDATE verify_event_outbox SET status = 'SENT', sent_at = NOW()"
                        + " WHERE id = #{id} AND status = 'PENDING'",
                String.join(" ", markSent.value()), "markSent SQL 文本须逐字等价");

        Update incrRetry = mapper.getMethod("incrRetry", Long.class).getAnnotation(Update.class);
        assertEquals("UPDATE verify_event_outbox SET retry_count = retry_count + 1"
                        + " WHERE id = #{id} AND status = 'PENDING'",
                String.join(" ", incrRetry.value()), "incrRetry SQL 文本须逐字等价");

        Update markExhausted = mapper.getMethod("markExhausted", Long.class).getAnnotation(Update.class);
        assertEquals("UPDATE verify_event_outbox SET status = 'EXHAUSTED'"
                        + " WHERE id = #{id} AND status = 'PENDING'",
                String.join(" ", markExhausted.value()), "markExhausted SQL 文本须逐字等价");

        Update markSentBatch = mapper.getMethod("markSentBatch", List.class).getAnnotation(Update.class);
        assertEquals("<script>UPDATE verify_event_outbox SET status = 'SENT', sent_at = NOW()"
                        + " WHERE status = 'PENDING' AND id IN <foreach collection='ids' item='id' open='('"
                        + " separator=',' close=')'>#{id}</foreach></script>",
                String.join(" ", markSentBatch.value()), "markSentBatch SQL 文本须逐字等价");

        Update replayExhausted = mapper.getMethod("replayExhausted", Long.class).getAnnotation(Update.class);
        assertEquals("UPDATE verify_event_outbox SET status = 'PENDING', retry_count = 0"
                        + " WHERE id = #{id} AND status = 'EXHAUSTED'",
                String.join(" ", replayExhausted.value()), "replayExhausted SQL 文本须逐字等价");

        Delete cleanSent = mapper.getMethod("cleanSentEvents", LocalDateTime.class, int.class)
                .getAnnotation(Delete.class);
        assertEquals("DELETE FROM verify_event_outbox WHERE status = 'SENT'"
                        + " AND sent_at < #{before} LIMIT #{limit}",
                String.join(" ", cleanSent.value()), "cleanSentEvents SQL 文本须逐字等价");
    }

    /** 结果已终判且 record 已同步 → 命中本地缓存直接返回，不重算、不重复排事件 */
    @Test
    void verify_cachedFinal_returnsWithoutRecompute() {
        VerdictResult cached = VerdictResult.builder().verdict(Verdict.PASSED).score(70)
                .recordId(1L).build();
        when(caffeineCache.getIfPresent("verify:result:1")).thenReturn(cached);
        when(recordApi.getRecord(1L)).thenReturn(Result.success(
                record(1L, RecordStatus.PASSED.getCode(), SportType.RUNNING.getCode(), 1)));

        VerdictResult result = service.verify(1L);

        assertSame(cached, result);
        verify(verificationResultMapper, never()).initVerifying(anyLong());
        verify(outboxMapper, never()).insert(any(VerifyEventOutbox.class));
    }

    /** 结果已终判但 record 仍 VERIFYING（历史回调失败）→ 仅补偿回调迁到终态，不再重算不重排事件 */
    @Test
    void verify_dbFinalRecordStillVerifying_reconcilesCallbackOnly() {
        VerificationResult row = new VerificationResult();
        row.setRecordId(1L);
        row.setVerdict(Verdict.PASSED.getCode());
        row.setScore(70);
        when(verificationResultMapper.selectById(1L)).thenReturn(row);
        when(recordApi.getRecord(1L)).thenReturn(Result.success(
                record(1L, RecordStatus.VERIFYING.getCode(), SportType.RUNNING.getCode(), 0)));
        when(recordApi.statusCallback(anyLong(), any(StatusCallbackDTO.class)))
                .thenReturn(Result.success());

        VerdictResult result = service.verify(1L);

        assertEquals(Verdict.PASSED, result.getVerdict());
        ArgumentCaptor<StatusCallbackDTO> callback = ArgumentCaptor.forClass(StatusCallbackDTO.class);
        verify(recordApi).statusCallback(eq(1L), callback.capture());
        assertNull(callback.getValue().getVerifiedDistanceKm());
        verify(verificationResultMapper, never()).initVerifying(anyLong());
        verify(outboxMapper, never()).insert(any(VerifyEventOutbox.class));
    }

    @Test
    void verify_lostFinalizeUsesCommittedVerdictForRecoveryWithoutPublishing() {
        stubHappyVerify(); // 计算分支建议 PASSED，已经提交的结果为 REJECTED
        VerificationResult committed = new VerificationResult();
        committed.setRecordId(1L);
        committed.setVerdict(Verdict.REJECTED.getCode());
        committed.setScore(90);
        committed.setVerifiedDistanceKm(new BigDecimal("0.00"));
        when(verificationResultMapper.selectById(1L)).thenReturn(null, committed);
        when(verificationResultMapper.finalizeVerifying(any())).thenReturn(0);
        when(recordApi.getRecord(1L)).thenReturn(Result.success(
                record(1L, RecordStatus.MANUAL_REVIEW.getCode(), SportType.RUNNING.getCode(), 2)));

        VerdictResult result = service.verify(1L);

        assertEquals(Verdict.REJECTED, result.getVerdict());
        assertEquals(90, result.getScore());
        ArgumentCaptor<StatusCallbackDTO> callback = ArgumentCaptor.forClass(StatusCallbackDTO.class);
        verify(recordApi).statusCallback(eq(1L), callback.capture());
        assertEquals(RecordStatus.MANUAL_REVIEW.getCode(), callback.getValue().getFromStatus());
        assertEquals(RecordStatus.REJECTED.getCode(), callback.getValue().getToStatus());
        assertEquals(2, callback.getValue().getVersion());
        assertEquals(new BigDecimal("0.00"), callback.getValue().getVerifiedDistanceKm());
        verify(outboxMapper, never()).insert(any(VerifyEventOutbox.class));
        verify(caffeineCache, never()).put(anyString(), any());
    }

    // ==================== 终判（维持拒绝 / 改判通过） ====================

    private Appeal appeal(int status) {
        Appeal appeal = new Appeal();
        appeal.setId(9L);
        appeal.setRecordId(5L);
        appeal.setUserId(100L);
        appeal.setStatus(status);
        return appeal;
    }

    private void stubAppeal(int targetStatus) {
        Appeal appeal = appeal(AppealStatus.PENDING.getCode());
        when(appealMapper.selectById(9L)).thenReturn(appeal);
        when(appealMapper.updateStatus(eq(9L), eq(AppealStatus.PENDING.getCode()),
                eq(targetStatus), eq("admin"), nullable(String.class))).thenReturn(1);
        when(verificationResultMapper.updateAppealVerdict(eq(5L), anyInt())).thenReturn(1);
        when(recordApi.getRecord(5L)).thenReturn(Result.success(
                record(5L, RecordStatus.APPEALING.getCode(), SportType.RUNNING.getCode(), 1)));
        when(recordApi.statusCallback(anyLong(), any(StatusCallbackDTO.class)))
                .thenReturn(Result.success());
    }

    /** 终判维持拒绝（pass=false）：appeal → RE_CONFIRMED，回调 record → RE_CONFIRMED，排 REJECTED 事件行 */
    @Test
    void reviewAppeal_reConfirmed_staysRejected() {
        stubAppeal(AppealStatus.RE_CONFIRMED.getCode());
        AppealReviewDTO dto = new AppealReviewDTO();
        dto.setPass(false);
        dto.setOperator("admin");
        dto.setRecheckResult("复核驳回");

        AppealDTO result = service.reviewAppeal(9L, dto);

        assertEquals(AppealStatus.RE_CONFIRMED.getCode(), result.getStatus());
        assertEquals("admin", result.getOperator());
        VerifyEventOutbox row = captureOutboxRow();
        assertEquals(RecordVerifyEvents.TAG_REJECTED, row.getTag());
        assertTrue(row.getPayload().contains("\"recordId\":5"));
        ArgumentCaptor<StatusCallbackDTO> cb = ArgumentCaptor.forClass(StatusCallbackDTO.class);
        verify(recordApi).statusCallback(eq(5L), cb.capture());
        assertEquals(RecordStatus.APPEALING.getCode(), cb.getValue().getFromStatus());
        assertEquals(RecordStatus.RE_CONFIRMED.getCode(), cb.getValue().getToStatus());
        assertNull(cb.getValue().getVerifiedDistanceKm());
    }

    /** 终判改判通过（pass=true）：appeal → RE_PASSED，回调 record → RE_PASSED，排 VERIFIED 事件行（不直发） */
    @Test
    @SuppressWarnings("unchecked")
    void reviewAppeal_rePassed_allowsThrough() {
        stubAppeal(AppealStatus.RE_PASSED.getCode());
        AppealReviewDTO dto = new AppealReviewDTO();
        dto.setPass(true);
        dto.setOperator("admin");
        dto.setRecheckResult("复核通过");

        AppealDTO result = service.reviewAppeal(9L, dto);

        assertEquals(AppealStatus.RE_PASSED.getCode(), result.getStatus());
        assertEquals(RecordVerifyEvents.TAG_VERIFIED, captureOutboxRow().getTag());
        verify(rocketMQTemplate, never()).syncSend(anyString(), any(Message.class));
    }

    /** 已终判的申诉不能切换结论。 */
    @Test
    void reviewAppeal_notPending_rejected() {
        Appeal appeal = new Appeal();
        appeal.setId(9L);
        appeal.setStatus(AppealStatus.RE_CONFIRMED.getCode());
        when(appealMapper.selectById(9L)).thenReturn(appeal);

        BizException e = assertThrows(BizException.class,
                () -> service.reviewAppeal(9L, dto(true)));
        assertEquals(ResultCode.APPEAL_STATUS_INVALID.getCode(), e.getCode());
        verify(outboxMapper, never()).insert(any(VerifyEventOutbox.class));
    }

    /** 终判乐观锁冲突（影响 0 行）→ 3006，且不给未生效的终判排事件行、不回写判定主表、不失效缓存 */
    @Test
    void reviewAppeal_conflict_zeroRows_throws() {
        when(appealMapper.selectById(9L)).thenReturn(appeal(AppealStatus.PENDING.getCode()),
                appeal(AppealStatus.RE_CONFIRMED.getCode()));
        when(recordApi.getRecord(5L)).thenReturn(Result.success(
                record(5L, RecordStatus.APPEALING.getCode(), SportType.RUNNING.getCode(), 1)));

        BizException e = assertThrows(BizException.class,
                () -> service.reviewAppeal(9L, dto(true)));
        assertEquals(ResultCode.APPEAL_STATUS_INVALID.getCode(), e.getCode());
        verify(outboxMapper, never()).insert(any(VerifyEventOutbox.class));
        verify(verificationResultMapper, never()).updateAppealVerdict(anyLong(), anyInt());
        verify(caffeineCache, never()).invalidate(anyString());
    }

    /** 终判改判通过（pass=true）：判定主表 verdict 显式回写 PASSED + 本地缓存失效（TASK-235 回写闭环） */
    @Test
    @SuppressWarnings("unchecked")
    void reviewAppeal_rePassed_writesBackVerdictAndInvalidatesCache() {
        stubAppeal(AppealStatus.RE_PASSED.getCode());
        AppealReviewDTO dto = new AppealReviewDTO();
        dto.setPass(true);
        dto.setOperator("admin");
        dto.setRecheckResult("复核通过");

        service.reviewAppeal(9L, dto);

        verify(verificationResultMapper).updateAppealVerdict(5L, Verdict.PASSED.getCode());
        verify(caffeineCache).invalidate("verify:result:5");
    }

    /** 终判维持原判（pass=false）：判定主表 verdict 显式回写 REJECTED + 本地缓存失效（TASK-235 回写闭环） */
    @Test
    @SuppressWarnings("unchecked")
    void reviewAppeal_reConfirmed_writesBackVerdictAndInvalidatesCache() {
        stubAppeal(AppealStatus.RE_CONFIRMED.getCode());
        AppealReviewDTO dto = new AppealReviewDTO();
        dto.setPass(false);
        dto.setOperator("admin");
        dto.setRecheckResult("复核驳回");

        service.reviewAppeal(9L, dto);

        verify(verificationResultMapper).updateAppealVerdict(5L, Verdict.REJECTED.getCode());
        verify(caffeineCache).invalidate("verify:result:5");
    }

    /** 终判 pass 为 null（防御兜底，E22 TASK-256）：service 层 null→false 作维持拒绝，
     *  权威拦截在 Controller 的 @Valid（漏传返回 400），此处仅保证不 NPE、不静默作改判通过。 */
    @Test
    void reviewAppeal_passNull_defensiveReject() {
        stubAppeal(AppealStatus.RE_CONFIRMED.getCode());
        AppealReviewDTO dto = new AppealReviewDTO();
        dto.setOperator("admin");
        dto.setRecheckResult("复核驳回"); // pass 未设置 → null

        AppealDTO result = service.reviewAppeal(9L, dto);

        assertEquals(AppealStatus.RE_CONFIRMED.getCode(), result.getStatus(), "pass=null 防御性按维持拒绝处理");
        assertEquals(RecordVerifyEvents.TAG_REJECTED, captureOutboxRow().getTag());
    }

    @Test
    void reviewAppeal_beforeRecordAcceptsAppealLeavesReviewPending() {
        when(appealMapper.selectById(9L)).thenReturn(appeal(AppealStatus.PENDING.getCode()));
        when(recordApi.getRecord(5L)).thenReturn(Result.success(
                record(5L, RecordStatus.REJECTED.getCode(), SportType.RUNNING.getCode(), 1)));

        BizException failure = assertThrows(BizException.class, () -> service.reviewAppeal(9L, dto(true)));

        assertEquals(ResultCode.RECORD_STATUS_INVALID.getCode(), failure.getCode());
        verify(appealMapper, never()).updateStatus(anyLong(), anyInt(), anyInt(), any(), any());
        verify(verificationResultMapper, never()).updateAppealVerdict(anyLong(), anyInt());
        verify(outboxMapper, never()).insert(any(VerifyEventOutbox.class));
    }

    @Test
    void reviewAppeal_whenCallbackFailedRepeatsOnlyCallbackWithOriginalReview() {
        stubAppeal(AppealStatus.RE_PASSED.getCode());
        when(recordApi.statusCallback(anyLong(), any(StatusCallbackDTO.class)))
                .thenReturn(Result.failure(ResultCode.RECORD_STATUS_INVALID), Result.success());
        AppealReviewDTO first = dto(true);
        first.setRecheckResult("原复核结论");
        assertThrows(BizException.class, () -> service.reviewAppeal(9L, first));

        AppealReviewDTO retry = dto(true);
        retry.setOperator("second-admin");
        retry.setRecheckResult("重试文本");
        AppealDTO result = service.reviewAppeal(9L, retry);

        assertEquals("admin", result.getOperator());
        assertEquals("原复核结论", result.getRecheckResult());
        verify(appealMapper).updateStatus(9L, AppealStatus.PENDING.getCode(),
                AppealStatus.RE_PASSED.getCode(), "admin", "原复核结论");
        verify(verificationResultMapper).updateAppealVerdict(5L, Verdict.PASSED.getCode());
        verify(outboxMapper).insert(any(VerifyEventOutbox.class));
        verify(recordApi, times(2)).statusCallback(eq(5L), any(StatusCallbackDTO.class));
    }

    @Test
    void reviewAppeal_sameDecisionWonConcurrentlyReturnsStoredReview() {
        Appeal winner = appeal(AppealStatus.RE_PASSED.getCode());
        winner.setOperator("first-admin");
        when(appealMapper.selectById(9L)).thenReturn(appeal(AppealStatus.PENDING.getCode()), winner);
        when(recordApi.getRecord(5L)).thenReturn(
                Result.success(record(5L, RecordStatus.APPEALING.getCode(), SportType.RUNNING.getCode(), 1)),
                Result.success(record(5L, RecordStatus.RE_PASSED.getCode(), SportType.RUNNING.getCode(), 2)));

        AppealDTO result = service.reviewAppeal(9L, dto(true));

        assertEquals("first-admin", result.getOperator());
        verify(verificationResultMapper, never()).updateAppealVerdict(anyLong(), anyInt());
        verify(outboxMapper, never()).insert(any(VerifyEventOutbox.class));
        verify(recordApi, never()).statusCallback(anyLong(), any(StatusCallbackDTO.class));
    }

    private AppealReviewDTO dto(boolean pass) {
        AppealReviewDTO d = new AppealReviewDTO();
        d.setPass(pass);
        d.setOperator("admin");
        return d;
    }

    // ==================== 申诉幂等 ====================

    /** 建申诉单唯一键冲突 → 幂等返回既有申诉单（record_id 唯一） */
    @Test
    void createAppeal_duplicateKey_returnsExisting() {
        Appeal existing = new Appeal();
        existing.setId(3L);
        existing.setRecordId(5L);
        existing.setStatus(AppealStatus.PENDING.getCode());
        when(appealMapper.insert(any(Appeal.class))).thenThrow(new DuplicateKeyException("uk_record"));
        when(appealMapper.selectOne(any())).thenReturn(existing);

        AppealDTO result = service.createAppeal(new AppealCreateDTO(5L, 100L, "轨迹异常"));

        assertEquals(3L, result.getId());
        assertEquals(AppealStatus.PENDING.getCode(), result.getStatus());
    }

    /** 查询缺省：无判定结果 → 返回 VERIFYING 占位 */
    @Test
    void getVerificationResult_noRow_returnsVerifyingPlaceholder() {
        when(verificationResultMapper.selectById(1L)).thenReturn(null);

        com.sportverify.api.verify.dto.VerificationResultDTO dto =
                service.getVerificationResult(1L);

        assertEquals(1L, dto.getRecordId());
        assertEquals(Verdict.VERIFYING.getCode(), dto.getVerdict());
        assertNull(dto.getBusinessReasonCode());
        assertNull(dto.getBusinessReasonLabel());
    }

    @Test
    void getVerificationResult_returnsStoredBusinessReason() {
        VerificationResult row = new VerificationResult();
        row.setRecordId(2L);
        row.setVerdict(Verdict.PASSED.getCode());
        row.setBusinessReasonCode("MAP_COVERAGE_INSUFFICIENT");
        when(verificationResultMapper.selectById(2L)).thenReturn(row);

        com.sportverify.api.verify.dto.VerificationResultDTO dto =
                service.getVerificationResult(2L);

        assertEquals("MAP_COVERAGE_INSUFFICIENT", dto.getBusinessReasonCode());
        assertEquals("地图覆盖不足", dto.getBusinessReasonLabel());
    }

    @Test
    void getVerificationResult_legacyRow_derivesBusinessReasonFromEvidence() {
        VerificationResult row = new VerificationResult();
        row.setRecordId(3L);
        row.setVerdict(Verdict.PASSED.getCode());
        row.setRuleHits("{\"verdict\":\"PASSED\",\"hits\":[],\"ruleOutcomes\":{"
                + "\"R1_SPEED\":\"NO_HIT\",\"R2_ACCEL\":\"NO_HIT\",\"R3_STAY\":\"NO_HIT\","
                + "\"R4_DISTANCE\":\"NO_HIT\",\"R5_OFFROAD\":\"SKIPPED_NO_NEARBY_ROADS\"}}");
        when(verificationResultMapper.selectById(3L)).thenReturn(row);

        com.sportverify.api.verify.dto.VerificationResultDTO dto =
                service.getVerificationResult(3L);

        assertEquals("MAP_COVERAGE_INSUFFICIENT", dto.getBusinessReasonCode());
        assertEquals("地图覆盖不足", dto.getBusinessReasonLabel());
    }

    @Test
    void getVerificationResult_legacyR2Row_derivesTrackQuality() {
        VerificationResult row = new VerificationResult();
        row.setRecordId(4L);
        row.setVerdict(Verdict.REJECTED.getCode());
        row.setRuleHits("{\"verdict\":\"REJECTED\",\"hits\":[{\"rule\":\"R2_ACCEL\","
                + "\"level\":\"SOFT\",\"detail\":\"accel spikes 3 times\"}],\"ruleOutcomes\":{"
                + "\"R1_SPEED\":\"NO_HIT\",\"R2_ACCEL\":\"HIT\",\"R3_STAY\":\"NO_HIT\","
                + "\"R4_DISTANCE\":\"NO_HIT\",\"R5_OFFROAD\":\"NO_HIT\"}}");
        when(verificationResultMapper.selectById(4L)).thenReturn(row);

        com.sportverify.api.verify.dto.VerificationResultDTO dto =
                service.getVerificationResult(4L);

        assertEquals("TRACK_QUALITY_INSUFFICIENT", dto.getBusinessReasonCode());
        assertEquals("轨迹质量不足", dto.getBusinessReasonLabel());
    }

    // ==================== 待审申诉队列（B15；TASK-261 R3 LIMIT 收口） ====================

    /** 判别式（TASK-261 R3，G10 无界收口）：SQL 末段 LIMIT 200 + ORDER BY id DESC
     *  （截断保最新语义由排序方向承载；常量硬编码拼接，无注入面） */
    @Test
    @SuppressWarnings("unchecked")
    void listPendingAppeals_limit200OrderByIdDesc() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), Appeal.class);
        when(appealMapper.selectList(any())).thenReturn(List.of());

        service.listPendingAppeals();

        ArgumentCaptor<LambdaQueryWrapper> captor = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(appealMapper).selectList(captor.capture());
        String sql = captor.getValue().getSqlSegment();
        assertTrue(sql.contains("ORDER BY id DESC"), "截断保最新：必须按 id DESC 排序");
        assertTrue(sql.endsWith("LIMIT 200"), "无界收口：SQL 末段必须是 LIMIT 200");
    }

    /** 行为面：当页行（DB 侧已按 LIMIT 截断）逐条映射为 AppealDTO */
    @Test
    void listPendingAppeals_mapsRowsToDtos() {
        Appeal row = new Appeal();
        row.setId(9L);
        row.setRecordId(5L);
        row.setUserId(100L);
        when(appealMapper.selectList(any())).thenReturn(List.of(row));

        List<AppealDTO> out = service.listPendingAppeals();

        assertEquals(1, out.size());
        assertEquals(9L, out.get(0).getId());
        assertEquals(5L, out.get(0).getRecordId());
    }
}
