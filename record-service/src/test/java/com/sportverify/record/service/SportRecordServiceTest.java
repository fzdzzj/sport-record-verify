package com.sportverify.record.service;

import com.sportverify.api.leaderboard.LeaderboardApi;
import com.sportverify.api.record.RecordStatus;
import com.sportverify.api.record.dto.MyStatsDTO;
import com.sportverify.api.record.dto.MyStreakDTO;
import com.sportverify.api.record.dto.RecordSubmitDTO;
import com.sportverify.api.record.dto.RecordSubmitResultDTO;
import com.sportverify.api.record.dto.RecordSummaryDTO;
import com.sportverify.api.record.dto.RecordWithPointsDTO;
import com.sportverify.api.record.dto.SportRecordDTO;
import com.sportverify.api.record.dto.FeedItemDTO;
import com.sportverify.api.record.dto.StatusCallbackDTO;
import com.sportverify.api.record.dto.TrackPointDTO;
import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.ResultCode;
import com.sportverify.record.dto.RecordAggDTO;
import com.sportverify.record.entity.SportRecord;
import com.sportverify.record.entity.TrackPoint;
import com.sportverify.record.entity.TrackPointArchive;
import com.sportverify.record.mapper.SportRecordMapper;
import com.sportverify.record.mapper.TrackPointArchiveMapper;
import com.sportverify.record.mapper.TrackPointMapper;
import com.sportverify.record.mapper.RecordLikeMapper;
import com.sportverify.record.service.RecordLikeService;
import com.baomidou.mybatisplus.core.MybatisConfiguration;
import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper;
import com.baomidou.mybatisplus.core.metadata.TableInfoHelper;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import com.sportverify.api.verify.VerifyApi;
import com.sportverify.api.verify.dto.AppealCreateDTO;
import com.sportverify.api.verify.dto.AppealDTO;
import com.sportverify.api.verify.dto.VerificationResultDTO;
import com.sportverify.common.result.Result;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.apache.ibatis.builder.MapperBuilderAssistant;
import org.mockito.ArgumentCaptor;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.math.BigDecimal;
import java.time.DayOfWeek;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.ZoneId;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.anyInt;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * 运动记录服务单元测试（核心提交链路：提交主路径 / requestId 幂等 /
 * 并发重复提交 / 未知类型拒绝 / 分片键填充 / 批量插入开关 / 提交后事件降级）。
 *
 * <p>纯 Mockito：Mapper / RecordEventProducer / VerifyApi / VerifyDegradeService 全部 mock；
 * 不依赖 MySQL / Redis / RocketMQ。由于 {code submit} 内部调用
 * TransactionSynchronizationManager.registerSynchronization，测试需先 initSynchronization
 * 并手动触发 afterCommit，以覆盖提交成功后的「异步发事件 → 成功不降级 / 失败回调 Feign 直调 / 熔断转人工」分支。</p>
 */
class SportRecordServiceTest {

    private SportRecordMapper sportRecordMapper;
    private TrackPointMapper trackPointMapper;
    private TrackPointArchiveMapper trackPointArchiveMapper;
    private RecordOutbox recordOutbox;
    private VerifyApi verifyApi;
    private com.sportverify.api.user.UserApi userApi;
    private RecordLikeMapper recordLikeMapper;
    private RecordLikeService recordLikeService;
    private LeaderboardApi leaderboardApi;
    private SportRecordService service;

    @BeforeEach
    void setUp() {
        sportRecordMapper = mock(SportRecordMapper.class);
        trackPointMapper = mock(TrackPointMapper.class);
        trackPointArchiveMapper = mock(TrackPointArchiveMapper.class);
        recordOutbox = mock(RecordOutbox.class);
        when(sportRecordMapper.delete(any())).thenReturn(1);
        verifyApi = mock(VerifyApi.class);
        userApi = mock(com.sportverify.api.user.UserApi.class);
        recordLikeMapper = mock(RecordLikeMapper.class);
        recordLikeService = mock(RecordLikeService.class);
        leaderboardApi = mock(LeaderboardApi.class);
        service = new SportRecordService(sportRecordMapper, trackPointMapper, trackPointArchiveMapper,
                recordOutbox, verifyApi, userApi);
        service.setRecordLikeMapper(recordLikeMapper);
        service.setRecordLikeService(recordLikeService);
        service.setLeaderboardApi(leaderboardApi);
        service.setRecordAppeals(new RecordAppealAcceptance(sportRecordMapper, recordOutbox, verifyApi));
        // 无 Spring：@Value 不生效；setField 模拟产品默认 true（与 properties/@Value 缺省一致）
        ReflectionTestUtils.setField(service, "batchInsertEnabled", true);
    }

    /** 在事务同步上下文中执行 body，可选触发 afterCommit（提交后发事件分支） */
    private void inTx(Runnable body, boolean flushAfterCommit) {
        TransactionSynchronizationManager.initSynchronization();
        try {
            body.run();
            if (flushAfterCommit) {
                for (TransactionSynchronization s : TransactionSynchronizationManager.getSynchronizations()) {
                    s.afterCommit();
                }
            }
        } finally {
            TransactionSynchronizationManager.clearSynchronization();
        }
    }

    /** 提交成功：insert 回填 id=100（MyBatis-Plus 主键回填由 Mapper 触发，此处 mock 模拟） */
    private void stubInsertReturnsId() {
        doAnswer(inv -> {
            SportRecord r = inv.getArgument(0);
            r.setId(100L);
            return 1;
        }).when(sportRecordMapper).insert(any(SportRecord.class));
    }

    private RecordSubmitDTO dto(int sz, Integer sportType) {
        RecordSubmitDTO dto = new RecordSubmitDTO();
        dto.setRequestId("req-1");
        dto.setUserId(100L);
        dto.setSportType(sportType);
        dto.setStartTime(LocalDateTime.now());
        dto.setEndTime(LocalDateTime.now().plusMinutes(5));
        dto.setDistance(new BigDecimal("42.5"));
        dto.setDuration(1800);
        List<TrackPointDTO> points = new java.util.ArrayList<>();
        for (int i = 0; i < sz; i++) {
            TrackPointDTO p = new TrackPointDTO();
            p.setSeq(null);
            p.setLat(new BigDecimal("31.2300"));
            p.setLng(new BigDecimal("121.4737"));
            p.setTs(1_700_000_000_000L + i);
            points.add(p);
        }
        dto.setPoints(points);
        return dto;
    }

    // ==================== 提交主路径 ====================

    /**
     * 规范「提交事务不落不可见中间态」判别式：首次提交 INSERT 必须直接落
     * status=VERIFYING / version=0，submit 路径对 updateStatus 的调用次数为 0
     * （SUBMITTED 只作为历史行/回调路径的合法状态）；响应仍为 VERIFYING，
     * 写入待投递的 SUBMITTED 事件。
     *
     * <p>updateStatus 打桩返回 1 行只为让旧实现（先 INSERT SUBMITTED 再 UPDATE）
     * 走完全程，使红落在 INSERT 参数断言上而非迁移 0 行异常；新实现下该桩不被触碰
     * （由下方 never() 判别式守卫）。</p>
     */
    @Test
    void submit_insertsVerifyingDirectly_andNeverCallsUpdateStatus() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        when(sportRecordMapper.updateStatus(100L, RecordStatus.SUBMITTED.getCode(),
                RecordStatus.VERIFYING.getCode(), 0)).thenReturn(1);
        stubInsertReturnsId();

        inTx(() -> {
            RecordSubmitResultDTO result = service.submit(dto(2, 1));
            assertEquals(RecordStatus.VERIFYING.getCode(), result.getStatus(), "提交响应须为 VERIFYING");
            assertFalse(result.isDuplicated());
        }, true);

        ArgumentCaptor<SportRecord> insertCaptor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper).insert(insertCaptor.capture());
        SportRecord inserted = insertCaptor.getValue();
        assertEquals(RecordStatus.VERIFYING.getCode(), inserted.getStatus(),
                "首次提交 INSERT 必须直接落 VERIFYING，不得先落 SUBMITTED 再 UPDATE");
        assertEquals(0, inserted.getVersion());
        verify(sportRecordMapper, never()).updateStatus(anyLong(), anyInt(), anyInt(), anyInt());
        verify(recordOutbox).appendSubmission(100L, 100L);
    }

    /**
     * 显式 false → 逐条 INSERT：落主表（直接 VERIFYING）→ 逐条写轨迹 → 发事件。
     * TASK-139 后 submit 路径不再有 SUBMITTED→VERIFYING 的 updateStatus。
     */
    @Test
    void submit_happyPath_batchDisabled_writesPointsAndInsertsVerifying() {
        ReflectionTestUtils.setField(service, "batchInsertEnabled", false);
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();

        inTx(() -> {
            RecordSubmitResultDTO result = service.submit(dto(2, null)); // sportType=null → 缺省 RUNNING
            assertEquals(100L, result.getRecordId());
            assertEquals("req-1", result.getRequestId());
            assertEquals(RecordStatus.VERIFYING.getCode(), result.getStatus(), "提交响应须为 VERIFYING 中间态");
            assertFalse(result.isDuplicated());
        }, true);

        // 分片前提：轨迹点必须携带 user_id 分片键（从记录归属人填充）
        ArgumentCaptor<SportRecord> insertCaptor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper).insert(insertCaptor.capture());
        assertEquals(RecordStatus.VERIFYING.getCode(), insertCaptor.getValue().getStatus());
        verify(trackPointMapper, times(2)).insert(any(TrackPoint.class));
        verify(sportRecordMapper, never()).updateStatus(anyLong(), anyInt(), anyInt(), anyInt());
        verify(recordOutbox).appendSubmission(100L, 100L);
    }

    /** 默认/true → 走多值 insertBatch，不再逐条 insert */
    @Test
    void submit_empty_sportTypeDefaultsToRunning_andBatchEnabled_usesBatchInsert() {
        ReflectionTestUtils.setField(service, "batchInsertEnabled", true);
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();

        inTx(() -> {
            RecordSubmitResultDTO result = service.submit(dto(2, null));
            assertEquals(RecordStatus.VERIFYING.getCode(), result.getStatus());
        }, true);

        verify(trackPointMapper, never()).insert(any(TrackPoint.class));
        verify(trackPointMapper).insertBatch(any());
    }

    /** 轨迹点写入失败 → 事务回滚路径：不追加待投递消息（ADR-0009） */
    @Test
    void submit_trackInsertFails_doesNotPublishSubmitted() {
        ReflectionTestUtils.setField(service, "batchInsertEnabled", false);
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();
        when(trackPointMapper.insert(any(TrackPoint.class)))
                .thenThrow(new RuntimeException("track insert failed"));

        inTx(() -> assertThrows(RuntimeException.class, () -> service.submit(dto(2, 1))), false);

        // 轨迹写入失败后不能追加待投递消息。
        verify(recordOutbox, never()).appendSubmission(anyLong(), anyLong());
        verify(verifyApi, never()).triggerVerify(anyLong());
    }

    /**
     * TASK-140 connWait 归因桥接接线：计时开启时，首个 SQL（selectByRequestId）执行点
     * 线程必须已武装（物理连接获取等待才会归到本请求），事务完结（afterCompletion，
     * 含回滚语义）后解除；计时关闭时全程不武装。
     */
    @Test
    void submit_txTimingOn_armsConnWaitBeforeFirstSql_disarmsAfterCompletion() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();
        boolean[] armedDuringFirstSql = {false};
        doAnswer(inv -> {
            armedDuringFirstSql[0] = SubmitTxTiming.connWaitArmed();
            return null;
        }).when(sportRecordMapper).selectByRequestId(100L, "req-1", false);

        ReflectionTestUtils.setField(service, "txTimingEnabled", true);
        TransactionSynchronizationManager.initSynchronization();
        try {
            service.submit(dto(1, 1));
            assertTrue(armedDuringFirstSql[0], "首个 SQL 执行点线程必须已武装");
            for (TransactionSynchronization s : TransactionSynchronizationManager.getSynchronizations()) {
                s.afterCommit();
                s.afterCompletion(TransactionSynchronization.STATUS_COMMITTED);
            }
            assertFalse(SubmitTxTiming.connWaitArmed(), "事务完结（含回滚）后必须解除武装");
        } finally {
            TransactionSynchronizationManager.clearSynchronization();
            SubmitTxTiming.disarmConnWait();
        }

        // 计时关闭（产品默认）：同一请求全程不武装，零 ThreadLocal 写入
        ReflectionTestUtils.setField(service, "txTimingEnabled", false);
        TransactionSynchronizationManager.initSynchronization();
        try {
            boolean[] armedOnSecond = {true};
            doAnswer(inv -> {
                armedOnSecond[0] = SubmitTxTiming.connWaitArmed();
                return null;
            }).when(sportRecordMapper).selectByRequestId(100L, "req-2", false);
            RecordSubmitDTO second = dto(1, 1);
            second.setRequestId("req-2");
            service.submit(second);
            assertFalse(armedOnSecond[0], "计时关闭不得武装任何线程");
        } finally {
            TransactionSynchronizationManager.clearSynchronization();
        }
    }

    // ==================== 幂等 ====================

    /** 幂等前置命中：requestId 已有记录 → 直接返回原结果，不再落库 */
    @Test
    void submit_requestIdExisting_returnsOriginalIdempotently() {
        SportRecord existing = new SportRecord();
        existing.setId(7L);
        existing.setRequestId("req-1");
        existing.setStatus(RecordStatus.PASSED.getCode());
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(existing);

        inTx(() -> {
            RecordSubmitResultDTO result = service.submit(dto(1, 1));
            assertTrue(result.isDuplicated());
            assertEquals(7L, result.getRecordId());
            assertEquals(RecordStatus.PASSED.getCode(), result.getStatus());
        }, false);

        verify(sportRecordMapper, never()).insert(any(SportRecord.class));
        verify(trackPointMapper, never()).insert(any(TrackPoint.class));
    }

    @Test
    void submit_sameScopedKeyDifferentPayload_rejectsWithoutReturningOriginal() {
        RecordSubmitDTO input = dto(2, 1);
        SportRecord existing = new SportRecord();
        existing.setUserId(100L);
        existing.setRequestFingerprint(SubmissionFingerprint.of(input, 1, 0));
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(existing);
        input.getPoints().getFirst().setLat(new BigDecimal("30.15"));

        BizException conflict = assertThrows(BizException.class, () -> service.submit(input));

        assertEquals(ResultCode.SUBMISSION_PAYLOAD_CONFLICT.getCode(), conflict.getCode());
        verify(sportRecordMapper, never()).insert(any(SportRecord.class));
        verifyNoInteractions(recordOutbox);
    }

    /** 并发重复提交：insert 命中唯一键 → 回查原记录幂等返回 */
    @Test
    void submit_duplicateKeyOnInsert_returnsOrigin() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        when(sportRecordMapper.insert(any(SportRecord.class)))
                .thenThrow(new DuplicateKeyException("uk_request_id"));
        SportRecord origin = new SportRecord();
        origin.setId(8L);
        origin.setRequestId("req-1");
        origin.setStatus(RecordStatus.VERIFYING.getCode());
        when(sportRecordMapper.selectByRequestId(100L, "req-1", true)).thenReturn(origin);

        inTx(() -> {
            RecordSubmitResultDTO result = service.submit(dto(1, 1));
            assertTrue(result.isDuplicated());
            assertEquals(8L, result.getRecordId());
        }, false);
    }

    /** 幂等冲突但原记录查询失败 → 系统错误（不做错误掩盖） */
    @Test
    void submit_duplicateKeyButNoOrigin_throwsSystemError() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null, null); // 前置无 + 回查无
        when(sportRecordMapper.insert(any(SportRecord.class)))
                .thenThrow(new DuplicateKeyException("uk_request_id"));

        BizException e = assertThrows(BizException.class, () -> service.submit(dto(1, 1)));
        assertEquals(ResultCode.SYSTEM_ERROR.getCode(), e.getCode());
    }

    // ==================== 活动身份幂等（换 requestId 重复导入同一活动） ====================

    /** 同用户同活动换 requestId：按活动指纹定位原记录，3004 语义返回，不 insert、不写轨迹/outbox。 */
    @Test
    void submit_sameActivityDifferentRequestId_returnsOriginalWithoutInsertOrOutbox() {
        when(sportRecordMapper.selectByRequestId(100L, "req-2", false)).thenReturn(null);
        SportRecord origin = new SportRecord();
        origin.setId(7L);
        origin.setRequestId("req-1");
        origin.setStatus(RecordStatus.PASSED.getCode());
        when(sportRecordMapper.selectByActivityFingerprint(eq(100L), anyString(), eq(false))).thenReturn(origin);

        RecordSubmitDTO req = dto(2, 1);
        req.setRequestId("req-2");
        RecordSubmitResultDTO result = service.submit(req);

        assertTrue(result.isDuplicated());
        assertEquals(7L, result.getRecordId());
        assertEquals("req-1", result.getRequestId());
        assertEquals(RecordStatus.PASSED.getCode(), result.getStatus());
        assertEquals("检测到相同活动记录，已定位原记录", result.getMessage());
        verify(sportRecordMapper, never()).insert(any(SportRecord.class));
        verifyNoInteractions(trackPointMapper, trackPointArchiveMapper, recordOutbox);
    }

    /** 并发撞活动唯一键：requestId 当前读查不到后，再按活动指纹锁定读回查并返回原记录。 */
    @Test
    void submit_activityUniqueKeyConflict_relooksUpOriginalByActivity() {
        when(sportRecordMapper.selectByRequestId(100L, "req-2", false)).thenReturn(null);
        when(sportRecordMapper.insert(any(SportRecord.class)))
                .thenThrow(new DuplicateKeyException("uk_user_activity_fingerprint"));
        when(sportRecordMapper.selectByRequestId(100L, "req-2", true)).thenReturn(null);
        SportRecord origin = new SportRecord();
        origin.setId(9L);
        origin.setRequestId("req-origin");
        origin.setStatus(RecordStatus.VERIFYING.getCode());
        when(sportRecordMapper.selectByActivityFingerprint(eq(100L), anyString(), eq(true))).thenReturn(origin);

        RecordSubmitDTO req = dto(1, 1);
        req.setRequestId("req-2");
        RecordSubmitResultDTO result = service.submit(req);

        assertTrue(result.isDuplicated());
        assertEquals(9L, result.getRecordId());
        assertEquals("req-origin", result.getRequestId());
        verify(trackPointMapper, never()).insertBatch(any());
        verify(recordOutbox, never()).appendSubmission(anyLong(), anyLong());
    }

    /** 不同活动（默认活动指纹查询无命中）：正常 insert 并携带活动指纹，继续写轨迹与 outbox。 */
    @Test
    void submit_newActivity_insertsWithActivityFingerprint() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        when(sportRecordMapper.selectByActivityFingerprint(eq(100L), anyString(), eq(false))).thenReturn(null);
        stubInsertReturnsId();

        RecordSubmitDTO req = dto(2, 1);
        inTx(() -> service.submit(req), true);

        ArgumentCaptor<SportRecord> captor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper).insert(captor.capture());
        String expected = ActivityFingerprint.of(1, req.getStartTime(), req.getEndTime(),
                req.getDistance(), req.getDuration(), req.getPoints());
        assertEquals(expected, captor.getValue().getActivityFingerprint());
        assertEquals(64, captor.getValue().getActivityFingerprint().length());
        verify(recordOutbox).appendSubmission(100L, 100L);
    }

    /** 活动指纹：stripTrailingZeros 等价、忽略 speed/ele；运动类型/时间/点位任一变化则不同。 */
    @Test
    void activityFingerprint_normalizesNumbers_andIgnoresSpeedAndEle() {
        LocalDateTime start = LocalDateTime.of(2024, 1, 2, 3, 4, 5);
        LocalDateTime end = start.plusMinutes(20);
        List<TrackPointDTO> points = List.of(
                pt(0, "31.2300", "121.4737", 1_700_000_000_000L),
                pt(1, "31.2305", "121.4738", 1_700_000_001_000L));
        String base = ActivityFingerprint.of(1, start, end, new BigDecimal("2.0"), 1200, points);

        assertEquals(base, ActivityFingerprint.of(1, start, end, new BigDecimal("2.00"), 1200, points));
        TrackPointDTO decorated0 = pt(0, "31.2300", "121.4737", 1_700_000_000_000L);
        decorated0.setSpeed(new BigDecimal("3.5"));
        decorated0.setEle(BigDecimal.ZERO);
        TrackPointDTO decorated1 = pt(1, "31.2305", "121.4738", 1_700_000_001_000L);
        decorated1.setEle(new BigDecimal("12.50"));
        assertEquals(base, ActivityFingerprint.of(1, start, end, new BigDecimal("2.0"), 1200,
                List.of(decorated0, decorated1)));

        assertNotEquals(base, ActivityFingerprint.of(2, start, end, new BigDecimal("2.0"), 1200, points));
        assertNotEquals(base, ActivityFingerprint.of(1, start, end.plusSeconds(1), new BigDecimal("2.0"), 1200, points));
        assertNotEquals(base, ActivityFingerprint.of(1, start, end, new BigDecimal("2.01"), 1200, points));
        assertNotEquals(base, ActivityFingerprint.of(1, start, end, new BigDecimal("2.0"), 1200,
                List.of(pt(0, "31.2300", "121.4737", 1_700_000_000_000L),
                        pt(1, "31.2305", "121.4738", 1_700_000_002_000L))));
    }

    /**
     * 申报指纹旧记录兼容：无 ele 的输入哈希与历史算法逐字节一致（固定 SHA-256 锚点）；
     * 有 ele（含 0）追加分隔字段后可与无 ele 区分，不同 ele 也可区分。
     */
    @Test
    void submissionFingerprint_withoutEle_matchesLegacyHash_andEleDistinguishes() {
        RecordSubmitDTO req = new RecordSubmitDTO();
        req.setRequestId("req-1");
        req.setUserId(100L);
        req.setSportType(1);
        req.setVisibility(0);
        req.setStartTime(LocalDateTime.of(2024, 1, 2, 3, 4, 5));
        req.setEndTime(LocalDateTime.of(2024, 1, 2, 3, 24, 5));
        req.setDistance(new BigDecimal("1.50"));
        req.setDuration(1200);
        TrackPointDTO p0 = pt(0, "31.2300", "121.4737", 1_700_000_000_000L);
        TrackPointDTO p1 = pt(1, "31.2305", "121.4738", 1_700_000_001_000L);
        p1.setSpeed(new BigDecimal("2.50"));
        req.setPoints(List.of(p0, p1));

        String legacy = SubmissionFingerprint.of(req, 1, 0);
        assertEquals("4c696c60ebedf1fd97e3c8370bf911f91387a97850615a6d3efce5719b38c02d", legacy);

        p0.setEle(BigDecimal.ZERO);
        String zeroEle = SubmissionFingerprint.of(req, 1, 0);
        assertNotEquals(legacy, zeroEle);
        p0.setEle(null);
        p1.setEle(new BigDecimal("2.50"));
        String nonZeroEle = SubmissionFingerprint.of(req, 1, 0);
        assertNotEquals(legacy, nonZeroEle);
        assertNotEquals(zeroEle, nonZeroEle);
        p1.setEle(null);
        assertEquals(legacy, SubmissionFingerprint.of(req, 1, 0));
    }

    /** ele 全链路透传：批量 INSERT 中 0 原样保留、null 保持无数据，不被当作缺失/非法。 */
    @Test
    void submit_eleZeroAndNull_preservedThroughBatchInsert() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();
        RecordSubmitDTO req = dto(2, 1);
        req.getPoints().get(0).setEle(new BigDecimal("0.00"));

        inTx(() -> service.submit(req), true);

        verify(trackPointMapper).insertBatch(argThat(batch -> batch != null && batch.size() == 2
                && batch.get(0).getEle() != null
                && batch.get(0).getEle().compareTo(BigDecimal.ZERO) == 0
                && batch.get(1).getEle() == null));
    }

    /** 未知运动类型（枚举外）→ 3007 拒绝，不落库 */
    @Test
    void submit_unknownSportType_rejected() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        BizException e = assertThrows(BizException.class, () -> service.submit(dto(1, 99)));
        assertEquals(ResultCode.SPORT_TYPE_INVALID.getCode(), e.getCode());
        verify(sportRecordMapper, never()).insert(any(SportRecord.class));
    }

    // ==================== 提交可见性（TASK-221，R4） ====================

    /** null visibility → 落库 PUBLIC(0)：新记录/旧客户端缺省默认公开（向后兼容） */
    @Test
    @SuppressWarnings("unchecked")
    void submit_visibilityNull_persistsPublic() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();

        inTx(() -> assertEquals(RecordStatus.VERIFYING.getCode(), service.submit(dto(1, 1)).getStatus()), true);

        ArgumentCaptor<SportRecord> captor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper).insert(captor.capture());
        assertEquals(Integer.valueOf(0), captor.getValue().getVisibility(), "null visibility 必须落库 PUBLIC(0)");
    }

    /** 显式 1（FRIENDS）/ 2（PRIVATE）→ 原样落库（独立 mapper 逐值断言） */
    @Test
    void submit_visibilityExplicit_persistsExactly() {
        for (int vis : new int[]{1, 2}) {
            SportRecordMapper localMapper = mock(SportRecordMapper.class);
            when(localMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
            doAnswer(inv -> {
                SportRecord r = inv.getArgument(0);
                r.setId(100L);
                return 1;
            }).when(localMapper).insert(any(SportRecord.class));
            SportRecordService localService = new SportRecordService(localMapper,
                    trackPointMapper, trackPointArchiveMapper, recordOutbox,
                    verifyApi, userApi);
            ReflectionTestUtils.setField(localService, "batchInsertEnabled", true);

            RecordSubmitDTO req = dto(1, 1);
            req.setVisibility(vis);
            inTx(() -> localService.submit(req), true);

            ArgumentCaptor<SportRecord> captor = ArgumentCaptor.forClass(SportRecord.class);
            verify(localMapper).insert(captor.capture());
            assertEquals(Integer.valueOf(vis), captor.getValue().getVisibility(),
                    "显式 visibility=" + vis + " 必须原样落库");
        }
    }

    /** 枚举外可见性 → 3007 拒绝，不落库（与未知运动类型同款 resolveSportType 先例） */
    @Test
    void submit_visibilityOutOfRange_rejected() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        RecordSubmitDTO req = dto(1, 1);
        req.setVisibility(99);

        BizException e = assertThrows(BizException.class, () -> service.submit(req));
        assertEquals(ResultCode.SPORT_TYPE_INVALID.getCode(), e.getCode());
        verify(sportRecordMapper, never()).insert(any(SportRecord.class));
    }

    @Test
    void submit_outboxInsertFailsDoesNotReportSuccess() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();
        doThrow(new IllegalStateException("outbox write failed")).when(recordOutbox).appendSubmission(100L, 100L);

        inTx(() -> assertThrows(IllegalStateException.class, () -> service.submit(dto(0, 1))), false);

        verifyNoInteractions(verifyApi);
    }

    // ==================== 物理推导与合理性校验（TASK-234） ====================

    /** 构造轨迹点（seq/lat/lng/ts 齐备） */
    private TrackPointDTO pt(int seq, String lat, String lng, long ts) {
        TrackPointDTO p = new TrackPointDTO();
        p.setSeq(seq);
        p.setLat(new BigDecimal(lat));
        p.setLng(new BigDecimal(lng));
        p.setTs(ts);
        return p;
    }

    /** 红 R1a：显式 startTime > endTime → 拒绝（不得倒流），不落库 */
    @Test
    void submit_startTimeAfterEndTime_rejected() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        RecordSubmitDTO req = dto(1, 1);
        req.setStartTime(LocalDateTime.now().minusDays(2));
        req.setEndTime(LocalDateTime.now().minusDays(3));

        IllegalArgumentException e = assertThrows(IllegalArgumentException.class, () -> service.submit(req));
        assertEquals("开始时间不能晚于结束时间", e.getMessage());
        verify(sportRecordMapper, never()).insert(any(SportRecord.class));
    }

    /** 红 R1b：显式 startTime 为未来时间 → 拒绝，不落库 */
    @Test
    void submit_startTimeInFuture_rejected() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        RecordSubmitDTO req = dto(1, 1);
        req.setStartTime(LocalDateTime.now().plusDays(1));
        req.setEndTime(req.getStartTime().plusMinutes(30)); // endTime 同步后移，避免先命中倒流校验

        IllegalArgumentException e = assertThrows(IllegalArgumentException.class, () -> service.submit(req));
        assertEquals("开始时间不能为未来时间", e.getMessage());
        verify(sportRecordMapper, never()).insert(any(SportRecord.class));
    }

    /**
     * 绿 R2：四字段全缺 + 轨迹非空 → 服务端按首末点推导 startTime/endTime/duration、
     * 相邻点 Haversine 累加推导 distance 落库（根除关键字段 NULL 破窗）。
     * 赤道 0.001° 段 ≈ 111.195 m → 0.111195 km 保留两位 = 0.11；首末 ts 差 1000ms → 时长 1s。
     */
    @Test
    void submit_missingMetrics_derivesFromTrackPoints() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();

        RecordSubmitDTO req = dto(1, 1);
        req.setStartTime(null);
        req.setEndTime(null);
        req.setDistance(null);
        req.setDuration(null);
        req.setPoints(List.of(
                pt(0, "0", "0", 1_700_000_000_000L),
                pt(1, "0", "0.001", 1_700_000_001_000L)));

        inTx(() -> assertEquals(RecordStatus.VERIFYING.getCode(), service.submit(req).getStatus()), true);

        ArgumentCaptor<SportRecord> captor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper).insert(captor.capture());
        SportRecord inserted = captor.getValue();
        assertEquals(LocalDateTime.ofInstant(Instant.ofEpochMilli(1_700_000_000_000L),
                        ZoneId.of("Asia/Shanghai")),
                inserted.getStartTime(), "startTime = 首点 ts（东八墙钟，TASK-259 口径）");
        assertEquals(LocalDateTime.ofInstant(Instant.ofEpochMilli(1_700_000_001_000L),
                        ZoneId.of("Asia/Shanghai")),
                inserted.getEndTime(), "endTime = 末点 ts（东八墙钟，TASK-259 口径）");
        assertEquals(Integer.valueOf(1), inserted.getDuration(), "时长 = 首末点毫秒差 / 1000");
        assertEquals(new BigDecimal("0.11"), inserted.getDistance(),
                "赤道 0.001° ≈ 111.195 m → 0.111195 km 保留两位 = 0.11");
    }

    /** 绿 R2b：部分字段缺失 → 只推导缺失项，显式提供项原样落库 */
    @Test
    void submit_partialMissingMetrics_derivesOnlyMissing() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();

        LocalDateTime start = LocalDateTime.now().minusDays(1);
        LocalDateTime end = start.plusMinutes(30);
        RecordSubmitDTO req = dto(1, 1);
        req.setStartTime(start);
        req.setEndTime(end);
        req.setDistance(null);
        req.setDuration(null);
        req.setPoints(List.of(
                pt(0, "0", "0", 1_700_000_000_000L),
                pt(1, "0", "0.001", 1_700_000_001_000L)));

        inTx(() -> service.submit(req), true);

        ArgumentCaptor<SportRecord> captor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper).insert(captor.capture());
        SportRecord inserted = captor.getValue();
        assertEquals(start, inserted.getStartTime(), "显式 startTime 不被推导覆盖");
        assertEquals(end, inserted.getEndTime(), "显式 endTime 不被推导覆盖");
        assertEquals(Integer.valueOf(1), inserted.getDuration(), "缺失时长由轨迹推导");
        assertEquals(new BigDecimal("0.11"), inserted.getDistance(), "缺失距离由轨迹推导");
    }

    /** 绿 R2c：四字段全显式提供 → 原样落库（不做推导，也不触发缺字段推导路径） */
    @Test
    void submit_explicitMetrics_persistedAsIs() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();

        LocalDateTime start = LocalDateTime.now().minusDays(1);
        LocalDateTime end = start.plusMinutes(30);
        RecordSubmitDTO req = dto(2, 1);
        req.setStartTime(start);
        req.setEndTime(end);
        req.setDistance(new BigDecimal("12.34"));
        req.setDuration(1800);

        inTx(() -> service.submit(req), true);

        ArgumentCaptor<SportRecord> captor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper).insert(captor.capture());
        SportRecord inserted = captor.getValue();
        assertEquals(start, inserted.getStartTime());
        assertEquals(end, inserted.getEndTime());
        assertEquals(new BigDecimal("12.34"), inserted.getDistance());
        assertEquals(Integer.valueOf(1800), inserted.getDuration());
    }

    // ==================== 时区语义边界（TASK-259：全链东八墙钟口径） ====================
    // 以下用例一律「固定 Instant + 显式 ZoneId」构造期望值，与 runner 默认时区无关；
    // 修前口径：推导按 ZoneOffset.UTC 墙钟落库，东八宿主机/容器下归日系统性偏移 8h。

    /** R4-1 跨日提交：UTC 前一日 16:00Z 恰为东八当日 00:00 → start_time 归东八当日（修前 UTC 墙钟归前一日 16:00）。 */
    @Test
    void submit_tzCrossDayBoundary_utcPrevDay1600DerivesEastEightMidnight() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();

        RecordSubmitDTO req = dto(0, 1);
        req.setStartTime(null);
        req.setEndTime(null);
        req.setDistance(null);
        req.setDuration(null);
        req.setPoints(List.of(pt(0, "0", "0",
                Instant.parse("2026-03-14T16:00:00Z").toEpochMilli())));

        inTx(() -> service.submit(req), true);

        ArgumentCaptor<SportRecord> captor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper).insert(captor.capture());
        assertEquals(LocalDateTime.of(2026, 3, 15, 0, 0), captor.getValue().getStartTime(),
                "UTC 前一日 16:00Z = 东八 2026-03-15 00:00 → 归东八当日（修前归 03-14 16:00）");
    }

    /** R4-2 东八 23:59 日界两侧：23:59 提交归当天、+2 分钟（东八次日 00:01）归次日。 */
    @Test
    void submit_tzBoundary2359SameDay_plus2minNextDay() {
        when(sportRecordMapper.selectByRequestId(100L, "req-tz-2359", false)).thenReturn(null);
        when(sportRecordMapper.selectByRequestId(100L, "req-tz-0001", false)).thenReturn(null);
        stubInsertReturnsId();

        RecordSubmitDTO before = dto(0, 1);
        before.setRequestId("req-tz-2359");
        before.setStartTime(null);
        before.setEndTime(null);
        before.setDistance(null);
        before.setDuration(null);
        before.setPoints(List.of(pt(0, "0", "0",
                Instant.parse("2026-03-15T15:59:00Z").toEpochMilli())));
        inTx(() -> service.submit(before), true);

        RecordSubmitDTO after = dto(0, 1);
        after.setRequestId("req-tz-0001");
        after.setStartTime(null);
        after.setEndTime(null);
        after.setDistance(null);
        after.setDuration(null);
        after.setPoints(List.of(pt(0, "0", "0",
                Instant.parse("2026-03-15T16:01:00Z").toEpochMilli())));
        inTx(() -> service.submit(after), true);

        ArgumentCaptor<SportRecord> captor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper, times(2)).insert(captor.capture());
        List<SportRecord> inserted = captor.getAllValues();
        assertEquals(LocalDate.of(2026, 3, 15), inserted.get(0).getStartTime().toLocalDate(),
                "东八 23:59:00 提交 → 归当天 03-15");
        assertEquals(LocalDateTime.of(2026, 3, 15, 23, 59), inserted.get(0).getStartTime());
        assertEquals(LocalDate.of(2026, 3, 16), inserted.get(1).getStartTime().toLocalDate(),
                "+2 分钟 = 东八次日 00:01 → 归次日 03-16（修前 UTC 墙钟归 03-15 16:01）");
        assertEquals(LocalDateTime.of(2026, 3, 16, 0, 1), inserted.get(1).getStartTime());
    }

    /** R4-3 晨跑归日：东八 07:00（= UTC 前一日 23:00Z）→ start_time 归东八当日 07:00（修前 UTC 墙钟形态为前一日 23:00，myStreak 会误断签）。 */
    @Test
    void submit_tzMorningRun0700_derivesEastEightSameDay() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();

        RecordSubmitDTO req = dto(0, 1);
        req.setStartTime(null);
        req.setEndTime(null);
        req.setDistance(null);
        req.setDuration(null);
        req.setPoints(List.of(pt(0, "0", "0",
                Instant.parse("2026-03-15T23:00:00Z").toEpochMilli())));

        inTx(() -> service.submit(req), true);

        ArgumentCaptor<SportRecord> captor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper).insert(captor.capture());
        assertEquals(LocalDateTime.of(2026, 3, 16, 7, 0), captor.getValue().getStartTime(),
                "UTC 前一日 23:00Z = 东八 2026-03-16 07:00 晨跑 → 归东八当日（修前归 03-15 23:00）");
    }

    /**
     * R4-3 伴言（myStreak 消费链）：同一晨跑按东八墙钟锚（03-16 07:00，R4-3 推导产物）归东八当日，
     * 与同日下午场同日去重 → longest=1；修前 UTC 墙钟锚（03-15 23:00）会把晨跑归前一日，
     * 与下午场构成 2 天假连击。归日值取自 start_time（显式 ZoneId 构造），与 runner 时区无关。
     */
    @Test
    @SuppressWarnings("unchecked")
    void myStreak_eastEightMorningAnchors_attributesSameDay() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        SportRecord morning = new SportRecord();
        morning.setUserId(200L);
        morning.setStatus(RecordStatus.PASSED.getCode());
        morning.setStartTime(LocalDateTime.of(2026, 3, 16, 7, 0));
        morning.setCreatedAt(LocalDateTime.of(2026, 3, 15, 23, 10));
        SportRecord afternoon = new SportRecord();
        afternoon.setUserId(200L);
        afternoon.setStatus(RecordStatus.PASSED.getCode());
        afternoon.setStartTime(LocalDateTime.of(2026, 3, 16, 15, 0));
        afternoon.setCreatedAt(LocalDateTime.of(2026, 3, 16, 15, 30));
        when(sportRecordMapper.selectList(any())).thenReturn(List.of(morning, afternoon));

        MyStreakDTO out = service.myStreak(200L);

        assertEquals(1, out.getLongest(),
                "两场均归东八 03-16 → 同日去重 longest=1（修前 UTC 墙钟锚晨跑归 03-15 → 假连击 2）");
    }

    /**
     * R4-4 周/月窗口对齐（记录侧供数）：东八周一 00:00 与月初 00:00 整点跨界 → start_time
     * 落入新周/新月首日。GoalService 周期窗口与周期榜按 COALESCE(start_time, created_at)
     * 于东八日界过滤（窗口界 LocalDate.now() 经容器 TZ 统一后为东八墙钟），记录侧供数在
     * 周界/月界瞬间的归属正确是窗口对齐的前提。
     */
    @Test
    void submit_tzWeekAndMonthBoundary_derivesNewWindowDay() {
        when(sportRecordMapper.selectByRequestId(100L, "req-tz-week", false)).thenReturn(null);
        when(sportRecordMapper.selectByRequestId(100L, "req-tz-month", false)).thenReturn(null);
        stubInsertReturnsId();

        RecordSubmitDTO week = dto(0, 1);
        week.setRequestId("req-tz-week");
        week.setStartTime(null);
        week.setEndTime(null);
        week.setDistance(null);
        week.setDuration(null);
        week.setPoints(List.of(pt(0, "0", "0",
                Instant.parse("2026-03-15T16:00:00Z").toEpochMilli())));
        inTx(() -> service.submit(week), true);

        RecordSubmitDTO month = dto(0, 1);
        month.setRequestId("req-tz-month");
        month.setStartTime(null);
        month.setEndTime(null);
        month.setDistance(null);
        month.setDuration(null);
        month.setPoints(List.of(pt(0, "0", "0",
                Instant.parse("2026-03-31T16:00:00Z").toEpochMilli())));
        inTx(() -> service.submit(month), true);

        ArgumentCaptor<SportRecord> captor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper, times(2)).insert(captor.capture());
        LocalDateTime weekStart = captor.getAllValues().get(0).getStartTime();
        assertEquals(LocalDateTime.of(2026, 3, 16, 0, 0), weekStart,
                "2026-03-15T16:00Z = 东八周一 00:00 → 归新周首日（修前 UTC 墙钟归周日 16:00）");
        assertEquals(DayOfWeek.MONDAY, weekStart.getDayOfWeek());
        LocalDateTime monthStart = captor.getAllValues().get(1).getStartTime();
        assertEquals(LocalDateTime.of(2026, 4, 1, 0, 0), monthStart,
                "2026-03-31T16:00Z = 东八月初 00:00 → 归新月首日（修前 UTC 墙钟归 3-31 16:00）");
        assertEquals(1, monthStart.getDayOfMonth());
    }

    /**
     * R4-5 推导帧自洽回归（TASK-259）：刚结束（约 30 分钟前）的轨迹推导 start_time 为东八墙钟，
     * 未来时间比对必须同帧 now(BUSINESS_ZONE)——修前推导值按 UTC 墙钟落库故比对帧同为 UTC；
     * 改区后若比对仍停留 UTC 墙钟（修前 validateTimeRationality 形态），东八墙钟恒超前 8h，
     * 8 小时内结束的真实提交会被误判「开始时间不能为未来时间」而拒绝。
     */
    @Test
    void submit_justFinishedTrack_derivedStartNotRejectedAsFuture() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        stubInsertReturnsId();

        Instant start = Instant.now().minusSeconds(30 * 60);
        RecordSubmitDTO req = dto(0, 1);
        req.setStartTime(null);
        req.setEndTime(null);
        req.setDistance(null);
        req.setDuration(null);
        req.setPoints(List.of(
                pt(0, "0", "0", start.toEpochMilli()),
                pt(1, "0", "0.001", start.plusSeconds(300).toEpochMilli())));

        inTx(() -> assertEquals(RecordStatus.VERIFYING.getCode(),
                service.submit(req).getStatus()), true);

        ArgumentCaptor<SportRecord> captor = ArgumentCaptor.forClass(SportRecord.class);
        verify(sportRecordMapper).insert(captor.capture());
        assertEquals(LocalDateTime.ofInstant(Instant.ofEpochMilli(start.toEpochMilli()),
                        ZoneId.of("Asia/Shanghai")),
                captor.getValue().getStartTime(), "start_time = 首点 ts 东八墙钟，且不被误判未来时间");
    }

    /** 红 R2d：轨迹首末点 ts 倒流（首点晚于末点）→ 推导后 startTime > endTime 拒绝，不落库 */
    @Test
    void submit_reversedPointTimestamps_rejected() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        RecordSubmitDTO req = dto(1, 1);
        req.setStartTime(null);
        req.setEndTime(null);
        req.setDistance(null);
        req.setDuration(null);
        req.setPoints(List.of(
                pt(0, "0", "0", 1_700_000_001_000L),
                pt(1, "0", "0.001", 1_700_000_000_000L)));

        IllegalArgumentException e = assertThrows(IllegalArgumentException.class, () -> service.submit(req));
        assertEquals("开始时间不能晚于结束时间", e.getMessage());
        verify(sportRecordMapper, never()).insert(any(SportRecord.class));
    }

    /** 红 R2e：轨迹点 ts 指向未来 → 推导 startTime 为未来时间拒绝（UTC 帧比对，跨时区确定） */
    @Test
    void submit_futurePointTimestamps_rejected() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        long futureTs = System.currentTimeMillis() + 86_400_000L; // 明天
        RecordSubmitDTO req = dto(1, 1);
        req.setStartTime(null);
        req.setEndTime(null);
        req.setDistance(null);
        req.setDuration(null);
        req.setPoints(List.of(
                pt(0, "0", "0", futureTs),
                pt(1, "0", "0.001", futureTs + 1000)));

        IllegalArgumentException e = assertThrows(IllegalArgumentException.class, () -> service.submit(req));
        assertEquals("开始时间不能为未来时间", e.getMessage());
        verify(sportRecordMapper, never()).insert(any(SportRecord.class));
    }

    /** 红 R2f：需推导时间但轨迹首末点缺 ts → 明确拒绝，不落库 */
    @Test
    void submit_missingPointTsForDerivation_rejected() {
        when(sportRecordMapper.selectByRequestId(100L, "req-1", false)).thenReturn(null);
        RecordSubmitDTO req = dto(1, 1);
        req.setStartTime(null);
        req.setEndTime(null);
        req.setDistance(null);
        req.setDuration(null);
        TrackPointDTO p0 = pt(0, "0", "0", 1_700_000_000_000L);
        p0.setTs(null);
        req.setPoints(List.of(p0));

        IllegalArgumentException e = assertThrows(IllegalArgumentException.class, () -> service.submit(req));
        assertEquals("轨迹点缺少时间戳（ts），无法推导开始/结束时间与时长", e.getMessage());
        verify(sportRecordMapper, never()).insert(any(SportRecord.class));
    }

    // ==================== 状态机中间态（回调） ====================

    /** 状态回调：目标状态与当前一致 → 幂等跳过，不发 UPDATE */
    @Test
    void statusCallback_sameStatus_idempotentSkip() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setStatus(RecordStatus.VERIFYING.getCode());
        when(sportRecordMapper.selectById(1L)).thenReturn(record);

        service.statusCallback(new StatusCallbackDTO(1L,
                RecordStatus.SUBMITTED.getCode(), RecordStatus.VERIFYING.getCode(), 0));

        verify(sportRecordMapper, never()).updateStatus(anyLong(), anyInt(), anyInt(), anyInt());
    }

    /** 状态回调：SUBMITTED → VERIFYING 正常迁移 */
    @Test
    void statusCallback_fromSubmittedToVerifying_success() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setStatus(RecordStatus.SUBMITTED.getCode());
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(sportRecordMapper.updateStatus(1L, RecordStatus.SUBMITTED.getCode(),
                RecordStatus.VERIFYING.getCode(), 0)).thenReturn(1);

        service.statusCallback(new StatusCallbackDTO(1L,
                RecordStatus.SUBMITTED.getCode(), RecordStatus.VERIFYING.getCode(), 0));

        verify(sportRecordMapper).updateStatus(1L, RecordStatus.SUBMITTED.getCode(),
                RecordStatus.VERIFYING.getCode(), 0);
    }

    /** 状态回调：乐观锁冲突（影响 0 行）→ 3003 并发冲突 */
    @Test
    void statusCallback_conflict_zeroRows_throws() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setStatus(RecordStatus.SUBMITTED.getCode());
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(sportRecordMapper.updateStatus(anyLong(), anyInt(), anyInt(), anyInt())).thenReturn(0);

        BizException e = assertThrows(BizException.class, () -> service.statusCallback(new StatusCallbackDTO(
                1L, RecordStatus.SUBMITTED.getCode(), RecordStatus.VERIFYING.getCode(), 0)));
        assertEquals(ResultCode.RECORD_STATUS_INVALID.getCode(), e.getCode());
    }

    /** 状态回调：记录不存在 → 3001 */
    @Test
    void statusCallback_recordNotFound_throws() {
        when(sportRecordMapper.selectById(1L)).thenReturn(null);

        BizException e = assertThrows(BizException.class, () -> service.statusCallback(new StatusCallbackDTO(
                1L, RecordStatus.SUBMITTED.getCode(), RecordStatus.VERIFYING.getCode(), 0)));
        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), e.getCode());
    }

    @Test
    void statusCallback_commitsEffectiveVersionWithoutAcceptingIllegalJump() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        int verifying = RecordStatus.VERIFYING.getCode();
        int passed = RecordStatus.PASSED.getCode();
        record.setStatus(verifying);
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(sportRecordMapper.applyInitialVerdict(new StatusCallbackDTO(1L, verifying, passed, 2))).thenReturn(1);

        assertThrows(BizException.class, () -> service.statusCallback(new StatusCallbackDTO(
                1L, verifying, RecordStatus.RE_PASSED.getCode(), 2)));
        verifyNoInteractions(recordOutbox);

        service.statusCallback(new StatusCallbackDTO(1L, verifying, passed, 2));
        verify(recordOutbox).appendStatus(1L, 100L, 3, passed);
    }

    @Test
    void statusCallback_keepsMeasuredZeroSeparateFromSubmittedDistance() {
        SportRecord record = new SportRecord();
        record.setUserId(100L);
        int verifying = RecordStatus.VERIFYING.getCode();
        int passed = RecordStatus.PASSED.getCode();
        record.setStatus(verifying);
        record.setDistance(new BigDecimal("99.00"));
        BigDecimal zero = new BigDecimal("0.00");
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(sportRecordMapper.applyInitialVerdict(new StatusCallbackDTO(1L, verifying, passed, 2, zero))).thenReturn(1);

        service.statusCallback(new StatusCallbackDTO(1L, verifying, passed, 2, zero));

        verify(sportRecordMapper).applyInitialVerdict(new StatusCallbackDTO(1L, verifying, passed, 2, zero));
        verify(recordOutbox).appendStatus(1L, 100L, 3, passed);
    }

    // ==================== 申诉 / 查询 ====================

    @Test
    void appeal_recordsAcceptanceBeforeCreatingReviewCase() {
        SportRecord record = rejectedAppealableRecord();
        when(sportRecordMapper.selectByIdForUpdate(5L)).thenReturn(record);
        when(sportRecordMapper.openAppeal(5L, 3, 4, 3, "理由", 14)).thenReturn(1);
        AppealDTO appeal = new AppealDTO();
        appeal.setId(9L);
        AppealCreateDTO request = new AppealCreateDTO(5L, 200L, "理由");
        when(verifyApi.createAppeal(request)).thenReturn(Result.success(appeal));

        assertEquals(appeal, service.appeal(5L, 200L, "理由"));

        var sequence = inOrder(sportRecordMapper, recordOutbox, verifyApi);
        sequence.verify(sportRecordMapper).selectByIdForUpdate(5L);
        sequence.verify(sportRecordMapper).openAppeal(5L, 3, 4, 3, "理由", 14);
        sequence.verify(recordOutbox).appendAppealCreation(5L, 200L, 4);
        sequence.verify(verifyApi).createAppeal(request);
    }

    @Test
    void appeal_atOrAfterDeadline_rejectsBeforeCreatingAppeal() {
        when(sportRecordMapper.selectByIdForUpdate(5L)).thenReturn(rejectedAppealableRecord());

        BizException e = assertThrows(BizException.class, () -> service.appeal(5L, 200L, "理由"));

        assertEquals(ResultCode.RECORD_STATUS_INVALID.getCode(), e.getCode());
        assertTrue(e.getMessage().contains("申诉期限已截止"));
        verify(sportRecordMapper).openAppeal(5L, 3, 4, 3, "理由", 14);
        verifyNoInteractions(recordOutbox, verifyApi);
    }

    @Test
    void appeal_callerMismatch_throwsForbidden() {
        when(sportRecordMapper.selectByIdForUpdate(5L)).thenReturn(rejectedAppealableRecord());

        BizException e = assertThrows(BizException.class, () -> service.appeal(5L, 100L, "理由"));

        assertEquals(ResultCode.FORBIDDEN.getCode(), e.getCode());
        verifyNoInteractions(recordOutbox, verifyApi);
    }

    @Test
    void appeal_callerNull_usesRecordOwner() {
        when(sportRecordMapper.selectByIdForUpdate(5L)).thenReturn(rejectedAppealableRecord());
        when(sportRecordMapper.openAppeal(5L, 3, 4, 3, "理由", 14)).thenReturn(1);
        when(verifyApi.createAppeal(any())).thenReturn(Result.success(new AppealDTO()));

        service.appeal(5L, null, "理由");

        verify(verifyApi).createAppeal(new AppealCreateDTO(5L, 200L, "理由"));
    }

    @Test
    void appeal_notRejected_throws() {
        SportRecord record = rejectedAppealableRecord();
        record.setStatus(RecordStatus.PASSED.getCode());
        when(sportRecordMapper.selectByIdForUpdate(5L)).thenReturn(record);

        BizException e = assertThrows(BizException.class, () -> service.appeal(5L, null, "理由"));
        assertEquals(ResultCode.RECORD_STATUS_INVALID.getCode(), e.getCode());
        verifyNoInteractions(recordOutbox, verifyApi);
    }

    @Test
    void appeal_recordNotFound_throws() {
        BizException e = assertThrows(BizException.class, () -> service.appeal(5L, null, "理由"));
        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), e.getCode());
        verifyNoInteractions(recordOutbox, verifyApi);
    }

    @Test
    void appeal_verifyUnavailable_returnsDurableAcceptance() {
        when(sportRecordMapper.selectByIdForUpdate(5L)).thenReturn(rejectedAppealableRecord());
        when(sportRecordMapper.openAppeal(5L, 3, 4, 3, "理由", 14)).thenReturn(1);
        when(verifyApi.createAppeal(any())).thenThrow(
                new BizException(ResultCode.VERIFY_SERVICE_UNAVAILABLE));

        AppealDTO out = service.appeal(5L, 200L, "理由");

        assertEquals(5L, out.getRecordId());
        assertNull(out.getId());
        assertEquals(0, out.getStatus());
        verify(recordOutbox).appendAppealCreation(5L, 200L, 4);
    }

    @Test
    void appeal_retryPreservesOriginalReasonAndDoesNotEnqueueAgain() {
        SportRecord record = rejectedAppealableRecord();
        record.setStatus(RecordStatus.APPEALING.getCode());
        record.setAppealReason("首次理由");
        when(sportRecordMapper.selectByIdForUpdate(5L)).thenReturn(record);
        AppealDTO appeal = new AppealDTO();
        appeal.setId(9L);
        when(verifyApi.createAppeal(new AppealCreateDTO(5L, 200L, "首次理由")))
                .thenReturn(Result.success(appeal));

        assertEquals(appeal, service.appeal(5L, 200L, "新理由"));
        verifyNoInteractions(recordOutbox);
    }

    @Test
    void appeal_outboxFailureDoesNotCallVerify() {
        when(sportRecordMapper.selectByIdForUpdate(5L)).thenReturn(rejectedAppealableRecord());
        when(sportRecordMapper.openAppeal(5L, 3, 4, 3, "理由", 14)).thenReturn(1);
        doThrow(new IllegalStateException("数据库异常"))
                .when(recordOutbox).appendAppealCreation(5L, 200L, 4);

        assertThrows(IllegalStateException.class, () -> service.appeal(5L, 200L, "理由"));

        verifyNoInteractions(verifyApi);
    }

    private SportRecord rejectedAppealableRecord() {
        SportRecord record = new SportRecord();
        record.setId(5L);
        record.setUserId(200L);
        record.setStatus(RecordStatus.REJECTED.getCode());
        record.setArchived(0);
        record.setVersion(3);
        return record;
    }

    @Test
    void deleteRecord_appealingPreservesRecordAndReviewCase() {
        SportRecord record = rejectedAppealableRecord();
        record.setStatus(RecordStatus.APPEALING.getCode());
        when(sportRecordMapper.selectByIdForUpdate(5L)).thenReturn(record);

        BizException e = assertThrows(BizException.class, () -> service.deleteRecord(200L, 5L));

        assertEquals(ResultCode.RECORD_STATUS_INVALID.getCode(), e.getCode());
        verifyNoInteractions(trackPointMapper, trackPointArchiveMapper, recordOutbox);
    }

    /** 查询判定结果：记录存在 → 经可见性门（owner 放行）透传 verify-api 结果 */
    @Test
    void getVerifyResult_delegatesToVerifyApi() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setVisibility(0); // PUBLIC
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        VerificationResultDTO v = new VerificationResultDTO();
        when(verifyApi.getVerificationResult(1L)).thenReturn(com.sportverify.common.result.Result.success(v));

        VerificationResultDTO out = service.getVerifyResult(1L, 100L);

        assertEquals(v, out);
        verify(verifyApi).getVerificationResult(1L);
    }

    /** 查询判定结果：记录不存在 → 3001 */
    @Test
    void getVerifyResult_recordNotFound_throws() {
        when(sportRecordMapper.selectById(1L)).thenReturn(null);

        BizException e = assertThrows(BizException.class, () -> service.getVerifyResult(1L, null));
        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), e.getCode());
    }

    // ==================== 读取面可见性门（TASK-221，R2/R3） ====================

    /** 红：PRIVATE 记录非归属人读取判定 → 403（FORBIDDEN），不透传 verify-api */
    @Test
    void getVerifyResult_privateRecord_stranger_throwsForbidden() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setVisibility(2); // PRIVATE
        when(sportRecordMapper.selectById(1L)).thenReturn(record);

        BizException e = assertThrows(BizException.class, () -> service.getVerifyResult(1L, 999L));
        assertEquals(ResultCode.FORBIDDEN.getCode(), e.getCode());
        verifyNoInteractions(userApi);
        verify(verifyApi, never()).getVerificationResult(anyLong());
    }

    /** 绿：PRIVATE 记录归属人读取判定 → 200，透传 verify-api 结果 */
    @Test
    void getVerifyResult_privateRecord_owner_passes() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setVisibility(2); // PRIVATE
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        VerificationResultDTO v = new VerificationResultDTO();
        when(verifyApi.getVerificationResult(1L)).thenReturn(com.sportverify.common.result.Result.success(v));

        VerificationResultDTO out = service.getVerifyResult(1L, 100L);

        assertEquals(v, out);
        verify(verifyApi).getVerificationResult(1L);
    }

    /** 绿：caller=null（鉴权关闭降级态）读取判定 → 放行，行为与今日持平（R3 降级态） */
    @Test
    void getVerifyResult_callerNull_degradeAllowed() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setVisibility(2); // PRIVATE 也不拦降级态
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        VerificationResultDTO v = new VerificationResultDTO();
        when(verifyApi.getVerificationResult(1L)).thenReturn(com.sportverify.common.result.Result.success(v));

        VerificationResultDTO out = service.getVerifyResult(1L, null);

        assertEquals(v, out);
        verify(verifyApi).getVerificationResult(1L);
    }

    /** 聚合拉取：记录存在 → 单次查主表 + 单次携带分片键查轨迹，字段与顺序正确 */
    @Test
    @SuppressWarnings("unchecked")
    void getRecordWithPoints_routesByUserIdAndAssemblesDto() {
        // MP 单测惯用初始化：注册 TrackPoint 列缓存，使 wrapper 的 lambda 列名可渲染
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), TrackPoint.class);

        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setStatus(RecordStatus.PASSED.getCode());
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        TrackPoint first = new TrackPoint();
        first.setSeq(1);
        TrackPoint second = new TrackPoint();
        second.setSeq(2);
        when(trackPointMapper.selectList(any())).thenReturn(List.of(first, second));

        RecordWithPointsDTO out = service.getRecordWithPoints(1L);

        assertEquals(1L, out.getRecord().getId());
        assertEquals(100L, out.getRecord().getUserId());
        assertEquals(RecordStatus.PASSED.getCode(), out.getRecord().getStatus());
        assertEquals(2, out.getPoints().size());
        assertEquals(1, out.getPoints().get(0).getSeq());
        assertEquals(2, out.getPoints().get(1).getSeq());
        verify(sportRecordMapper, times(1)).selectById(1L);
        ArgumentCaptor<LambdaQueryWrapper> wrapper = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(trackPointMapper, times(1)).selectList(wrapper.capture());
        String segment = wrapper.getValue().getSqlSegment();
        assertTrue(segment.contains("user_id ="), "轨迹查询必须携带分片键 user_id：" + segment);
        assertTrue(segment.contains("seq ASC"), "轨迹必须按 seq 升序：" + segment);
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(100L),
                "分片键取值必须为记录归属人 user_id=100");
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(1L));
    }

    /** 聚合拉取：记录不存在 → 3001 且不触轨迹表 */
    @Test
    void getRecordWithPoints_recordNotFound_throws() {
        when(sportRecordMapper.selectById(1L)).thenReturn(null);

        BizException e = assertThrows(BizException.class, () -> service.getRecordWithPoints(1L));

        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), e.getCode());
        verify(trackPointMapper, never()).selectList(any());
    }

    /** 分页轨迹：记录存在 → 透传分页结果 */
    @Test
    void pagePoints_delegates() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(trackPointMapper.selectPage(any(com.baomidou.mybatisplus.extension.plugins.pagination.Page.class),
                any())).thenReturn(new com.baomidou.mybatisplus.extension.plugins.pagination.Page<>(1, 20));

        var out = service.pagePoints(1L, 100L, 1, 20);

        assertEquals(0, out.getRecords().size());
    }

    /** 判别式（TASK-261 R2a，G4）：pagePoints 双钳制——page&lt;1 收敛 1、size 超限收敛 500（MAX_POINTS_PAGE_SIZE） */
    @Test
    @SuppressWarnings("unchecked")
    void pagePoints_clampsPageAndSize() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(trackPointMapper.selectPage(any(Page.class), any())).thenReturn(new Page<>(1, 20, 0));

        service.pagePoints(1L, 100L, 0, 100000);

        ArgumentCaptor<Page> page = ArgumentCaptor.forClass(Page.class);
        verify(trackPointMapper).selectPage(page.capture(), any());
        assertEquals(1L, page.getValue().getCurrent(), "page<1 必须收敛到 1");
        assertEquals(500L, page.getValue().getSize(), "size 超限必须收敛到 500");
    }

    // ==================== 归属校验（TASK-204，语义被 TASK-221 可见性门细化） ====================

    /** 红 R1a：PRIVATE 记录 caller 非归属人 → 403（FORBIDDEN），拒绝读取他人轨迹 */
    @Test
    void pagePoints_callerMismatch_throwsForbidden() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setVisibility(2); // PRIVATE（非归属人才 403；PUBLIC/FRIENDS 见下方门测试）
        when(sportRecordMapper.selectById(1L)).thenReturn(record);

        BizException e = assertThrows(BizException.class,
                () -> service.pagePoints(1L, 999L, 1, 20));
        assertEquals(ResultCode.FORBIDDEN.getCode(), e.getCode());
        verify(trackPointMapper, never()).selectPage(any(Page.class), any());
    }

    // ==================== 读取面可见性门（TASK-221，R2 门矩阵核心） ====================

    /** 绿：owner × PRIVATE → 放行（归属人读自己任何人可见性） */
    @Test
    void pagePoints_owner_privateRecord_passes() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setVisibility(2);
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(trackPointMapper.selectPage(any(com.baomidou.mybatisplus.extension.plugins.pagination.Page.class),
                any())).thenReturn(new com.baomidou.mybatisplus.extension.plugins.pagination.Page<>(1, 20));

        var out = service.pagePoints(1L, 100L, 1, 20);

        assertEquals(0, out.getRecords().size());
        verifyNoInteractions(userApi);
    }

    /** 绿：stranger × PUBLIC → 放行（premigration null 亦同，向后兼容）；不触 userService */
    @Test
    void pagePoints_stranger_publicRecord_passes() {
        for (Integer vis : new Integer[]{0, null}) {
            SportRecord record = new SportRecord();
            record.setId(1L);
            record.setUserId(100L);
            record.setVisibility(vis);
            when(sportRecordMapper.selectById(1L)).thenReturn(record);
            when(trackPointMapper.selectPage(any(com.baomidou.mybatisplus.extension.plugins.pagination.Page.class),
                    any())).thenReturn(new com.baomidou.mybatisplus.extension.plugins.pagination.Page<>(1, 20));

            var out = service.pagePoints(1L, 999L, 1, 20);

            assertEquals(0, out.getRecords().size());
        }
        verifyNoInteractions(userApi);
    }

    /** 绿：friend × FRIENDS → 放行（userApi.areFriends(owner, caller)=true） */
    @Test
    void pagePoints_friend_friendsRecord_passes() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setVisibility(1); // FRIENDS
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(userApi.areFriends(100L, 999L))
                .thenReturn(com.sportverify.common.result.Result.success(true));
        when(trackPointMapper.selectPage(any(com.baomidou.mybatisplus.extension.plugins.pagination.Page.class),
                any())).thenReturn(new com.baomidou.mybatisplus.extension.plugins.pagination.Page<>(1, 20));

        var out = service.pagePoints(1L, 999L, 1, 20);

        assertEquals(0, out.getRecords().size());
        verify(userApi).areFriends(100L, 999L);
    }

    /** 红：stranger × FRIENDS → 403（userApi.areFriends=false） */
    @Test
    void pagePoints_stranger_friendsRecord_throwsForbidden() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setVisibility(1); // FRIENDS
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(userApi.areFriends(100L, 999L))
                .thenReturn(com.sportverify.common.result.Result.success(false));

        BizException e = assertThrows(BizException.class,
                () -> service.pagePoints(1L, 999L, 1, 20));
        assertEquals(ResultCode.FORBIDDEN.getCode(), e.getCode());
        verify(trackPointMapper, never()).selectPage(any(Page.class), any());
        verify(userApi).areFriends(100L, 999L);
    }

    /** 红：userApi 抛异常 → FRIENDS 按非好友 403（fail-safe 隐私） */
    @Test
    void pagePoints_friendsRecord_userApiThrows_throwsForbidden() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setVisibility(1); // FRIENDS
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(userApi.areFriends(100L, 999L))
                .thenThrow(new RuntimeException("user-service 熔断"));

        BizException e = assertThrows(BizException.class,
                () -> service.pagePoints(1L, 999L, 1, 20));
        assertEquals(ResultCode.FORBIDDEN.getCode(), e.getCode());
        verify(trackPointMapper, never()).selectPage(any(Page.class), any());
    }

    /** 红：userApi 软降级返回非成功 Result（data=null）→ FRIENDS 按非好友 403（fail-safe 隐私） */
    @Test
    void pagePoints_friendsRecord_userApiDegrade_throwsForbidden() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setVisibility(1); // FRIENDS
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(userApi.areFriends(100L, 999L))
                .thenReturn(new com.sportverify.common.result.Result<>(4006, "不可用", null));

        BizException e = assertThrows(BizException.class,
                () -> service.pagePoints(1L, 999L, 1, 20));
        assertEquals(ResultCode.FORBIDDEN.getCode(), e.getCode());
        verify(trackPointMapper, never()).selectPage(any(Page.class), any());
    }

    /** 绿 R1b：caller == 记录归属人 → 正常分页 */
    @Test
    void pagePoints_callerIsOwner_passes() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(trackPointMapper.selectPage(any(com.baomidou.mybatisplus.extension.plugins.pagination.Page.class),
                any())).thenReturn(new com.baomidou.mybatisplus.extension.plugins.pagination.Page<>(1, 20));

        var out = service.pagePoints(1L, 100L, 1, 20);

        assertEquals(0, out.getRecords().size());
    }

    /** 绿 R1c：caller 为 null（鉴权关闭降级）→ 放行 */
    @Test
    void pagePoints_callerNull_degradeAllowed() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        when(trackPointMapper.selectPage(any(com.baomidou.mybatisplus.extension.plugins.pagination.Page.class),
                any())).thenReturn(new com.baomidou.mybatisplus.extension.plugins.pagination.Page<>(1, 20));

        var out = service.pagePoints(1L, null, 1, 20);

        assertEquals(0, out.getRecords().size());
    }

    // ==================== 批量可见性裁决（TASK-261 R1，getLikesBatch 授权承载） ====================

    /** 门矩阵批量等价：归属人/PUBLIC/存量 null 可见性放行、PRIVATE 非归属人剔除、入参顺序保持；
     *  无 FRIENDS 记录 → 零 Feign（懒拉触发条件） */
    @Test
    void assertCanViewBatch_matrixEquivalent_orderPreserved() {
        List<SportRecord> out = service.assertCanView(List.of(
                rec(1L, 100L, 1, 2, "5.00"),      // 归属人 × PRIVATE → 放行
                rec(2L, 200L, 1, 0, "5.00"),      // 陌生人 × PUBLIC → 放行
                rec(3L, 300L, 1, null, "5.00"),   // 存量行 visibility=null → 按 PUBLIC 放行
                rec(4L, 400L, 1, 2, "5.00")),     // 陌生人 × PRIVATE → 剔除（等价单条 403）
                100L);

        assertEquals(List.of(1L, 2L, 3L), out.stream().map(SportRecord::getId).toList(),
                "未过门记录必须剔除，且入参顺序保持");
        verifyNoInteractions(userApi);
    }

    /** caller=null（降级态）→ 整批放行（与单条门同语义），零 Feign */
    @Test
    void assertCanViewBatch_callerNull_degradePassesAll() {
        List<SportRecord> out = service.assertCanView(List.of(
                rec(1L, 400L, 1, 2, "5.00"), rec(2L, 200L, 1, 0, "5.00")), null);

        assertEquals(2, out.size());
        verifyNoInteractions(userApi);
    }

    /** 好友集单拉判别式（TASK-261 R1）：listFriendIds 恰一次、逐条 areFriends 零调用
     *  （批内 N 次串行 Feign → 至多 1 次） */
    @Test
    void assertCanViewBatch_friends_listFriendIdsOnce_areFriendsNever() {
        when(userApi.listFriendIds(100L)).thenReturn(Result.success(List.of(200L, 300L)));

        List<SportRecord> out = service.assertCanView(List.of(
                rec(1L, 200L, 1, 1, "5.00"), rec(2L, 300L, 1, 1, "5.00")), 100L);

        assertEquals(List.of(1L, 2L), out.stream().map(SportRecord::getId).toList(),
                "好友集命中：FRIENDS 记录放行");
        verify(userApi, times(1)).listFriendIds(100L);
        verify(userApi, never()).areFriends(anyLong(), anyLong());
    }

    /** 懒拉时机判别式：归属人×FRIENDS 不触发懒拉、首个非归属人 FRIENDS 触发后整批不再拉
     *  （混批恰一次；非好友 FRIENDS 剔除） */
    @Test
    void assertCanViewBatch_mixedBatch_friendSetFetchedExactlyOnce() {
        when(userApi.listFriendIds(100L)).thenReturn(Result.success(List.of(300L)));

        List<SportRecord> out = service.assertCanView(List.of(
                rec(1L, 100L, 1, 1, "5.00"),    // 归属人 × FRIENDS → 放行，不触发懒拉
                rec(2L, 200L, 1, 0, "5.00"),    // PUBLIC → 放行
                rec(3L, 300L, 1, 1, "5.00"),    // FRIENDS × 好友 → 放行（此处触发唯一一次懒拉）
                rec(4L, 400L, 1, 1, "5.00")),   // FRIENDS × 非好友 → 剔除
                100L);

        assertEquals(List.of(1L, 2L, 3L), out.stream().map(SportRecord::getId).toList());
        verify(userApi, times(1)).listFriendIds(100L);
    }

    /** fail-safe 降级（TASK-261 R1）：listFriendIds 软降级空列表 → FRIENDS 全跳过，其余保留
     *  （与 areFriends fallback false 同语义，隐私失败安全） */
    @Test
    void assertCanViewBatch_degradeEmptyFriendSet_friendsAllSkipped() {
        when(userApi.listFriendIds(100L)).thenReturn(Result.success(List.of()));

        List<SportRecord> out = service.assertCanView(List.of(
                rec(1L, 200L, 1, 1, "5.00"), rec(2L, 300L, 1, 0, "5.00")), 100L);

        assertEquals(List.of(2L), out.stream().map(SportRecord::getId).toList(),
                "降级空好友集：FRIENDS 记录必须全部按非好友剔除");
    }

    /** fail-safe 异常（TASK-261 R1）：listFriendIds 抛错 → FRIENDS 剔除不阻断（不向上抛） */
    @Test
    void assertCanViewBatch_listFriendIdsThrows_friendsSkippedFailSafe() {
        when(userApi.listFriendIds(100L)).thenThrow(new RuntimeException("熔断"));

        List<SportRecord> out = service.assertCanView(
                List.of(rec(1L, 200L, 1, 1, "5.00")), 100L);

        assertTrue(out.isEmpty(), "好友集拉取异常：FRIENDS 记录按非好友剔除，绝不整批报错");
    }

    // ==================== 我的记录（TASK-211） ====================

    /** R1a：mapper 过滤即身份——selectPage wrapper 必须携带 user_id=200 过滤（只查本人行） */
    @Test
    @SuppressWarnings("unchecked")
    void pageMyRecords_filtersByUserId() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        Page<SportRecord> mpPage = new Page<>(1, 20, 0);
        when(sportRecordMapper.selectPage(any(Page.class), any())).thenReturn(mpPage);

        Page<RecordSummaryDTO> out = service.pageMyRecords(200L, 1, 20);

        assertEquals(0, out.getRecords().size());
        ArgumentCaptor<LambdaQueryWrapper> wrapper = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper).selectPage(any(Page.class), wrapper.capture());
        assertTrue(wrapper.getValue().getSqlSegment().contains("user_id ="),
                "归属即身份：分页查询必须带 user_id 过滤");
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(200L),
                "过滤值必须是解析出的归属人 user_id=200");
    }

    /** R1b：分页边界——page 下限 1、size 上限 500、默认由控制器 20 承担（此处夹取测试） */
    @Test
    @SuppressWarnings("unchecked")
    void pageMyRecords_clampsPageAndSize() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        when(sportRecordMapper.selectPage(any(Page.class), any()))
                .thenAnswer(inv -> {
                    Page<SportRecord> p = inv.getArgument(0);
                    return new Page<>(p.getCurrent(), p.getSize(), 0);
                });

        service.pageMyRecords(200L, 0, 501);
        service.pageMyRecords(200L, -5, 1);
        service.pageMyRecords(200L, 2, 500);

        ArgumentCaptor<Page> pageArg = ArgumentCaptor.forClass(Page.class);
        verify(sportRecordMapper, times(3)).selectPage(pageArg.capture(), any());
        java.util.List<Page> pages = pageArg.getAllValues();
        assertEquals(1L, pages.get(0).getCurrent(), "page 下限 1");
        assertEquals(500L, pages.get(0).getSize(), "size cap 500");
        assertEquals(1L, pages.get(1).getCurrent(), "负 page 夹到 1");
        assertEquals(1L, pages.get(1).getSize(), "size 下限 1");
        assertEquals(2L, pages.get(2).getCurrent());
        assertEquals(500L, pages.get(2).getSize());
    }

    /** R1b：形如 points 端点的 Page 分页形态——DTO 字段映射完整（id/sportType/distance/status/createdAt） */
    @Test
    @SuppressWarnings("unchecked")
    void pageMyRecords_mapsToSummaryDto() {
        SportRecord rec = new SportRecord();
        rec.setId(9L);
        rec.setUserId(200L);
        rec.setSportType(1);
        rec.setDistance(new BigDecimal("12.5"));
        rec.setStatus(RecordStatus.PASSED.getCode());
        rec.setCreatedAt(LocalDateTime.of(2026, 10, 1, 10, 0));
        Page<SportRecord> mpPage = new Page<>(1, 20, 1);
        mpPage.setRecords(java.util.List.of(rec));
        when(sportRecordMapper.selectPage(any(Page.class), any())).thenReturn(mpPage);

        Page<RecordSummaryDTO> out = service.pageMyRecords(200L, 1, 20);

        assertEquals(1, out.getTotal());
        assertEquals(1, out.getRecords().size());
        RecordSummaryDTO dto = out.getRecords().get(0);
        assertEquals(9L, dto.getId());
        assertEquals(1, dto.getSportType());
        assertEquals(new BigDecimal("12.5"), dto.getDistance());
        assertEquals(RecordStatus.PASSED.getCode(), dto.getStatus());
        assertEquals(LocalDateTime.of(2026, 10, 1, 10, 0), dto.getCreatedAt());
    }

    /** R1d：空结果 → 空 Page（非错误，total=0、records 空） */
    @Test
    @SuppressWarnings("unchecked")
    void pageMyRecords_emptyReturnsEmptyPage() {
        when(sportRecordMapper.selectPage(any(Page.class), any()))
                .thenReturn(new Page<SportRecord>(1, 20, 0));

        Page<RecordSummaryDTO> out = service.pageMyRecords(200L, 1, 20);

        assertEquals(0L, out.getTotal());
        assertEquals(0, out.getRecords().size());
    }

    /** TASK-224 R2 + G11/TASK-260 R4：全量过滤参数（sportType/status/startDate/endDate）组合生效，日期过滤按 COALESCE 活动时间口径 */
    @Test
    @SuppressWarnings("unchecked")
    void pageMyRecords_withAllFilters_buildsCorrectWrapper() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        Page<SportRecord> mpPage = new Page<>(1, 20, 0);
        when(sportRecordMapper.selectPage(any(Page.class), any())).thenReturn(mpPage);

        LocalDate start = LocalDate.of(2026, 10, 1);
        LocalDate end = LocalDate.of(2026, 10, 5);
        Page<RecordSummaryDTO> out = service.pageMyRecords(200L, 1, 20, 1, 2, start, end);

        assertEquals(0, out.getRecords().size());
        ArgumentCaptor<LambdaQueryWrapper> wrapper = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper).selectPage(any(Page.class), wrapper.capture());
        String sql = wrapper.getValue().getSqlSegment();
        assertTrue(sql.contains("user_id ="), "必须含 user_id 过滤");
        assertTrue(sql.contains("sport_type ="), "必须含 sport_type 过滤");
        assertTrue(sql.contains("status ="), "必须含 status 过滤");
        assertTrue(sql.contains("COALESCE(start_time, created_at) >="),
                "必须含 COALESCE(start_time, created_at) >= 过滤（G11 活动时间口径）：" + sql);
        assertTrue(sql.contains("COALESCE(start_time, created_at) <="),
                "必须含 COALESCE(start_time, created_at) <= 过滤（G11 活动时间口径）：" + sql);
        assertTrue(sql.contains("ORDER BY created_at DESC"), "必须保持 createdAt 倒序");
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(200L));
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(1));
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(2));
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(start.atStartOfDay()));
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(end.atTime(LocalTime.MAX)));
    }

    /** TASK-224 R2：单维度过滤启用时，其余条件为 null 跳过（空条件不污染 wrapper） */
    @Test
    @SuppressWarnings("unchecked")
    void pageMyRecords_individualFilters_buildsCorrectWrapper() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        Page<SportRecord> mpPage = new Page<>(1, 20, 0);
        when(sportRecordMapper.selectPage(any(Page.class), any())).thenReturn(mpPage);

        // 仅 sportType
        service.pageMyRecords(200L, 1, 20, 2, null, null, null);
        ArgumentCaptor<LambdaQueryWrapper> captor1 = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper).selectPage(any(Page.class), captor1.capture());
        assertTrue(captor1.getValue().getSqlSegment().contains("sport_type ="));
        assertFalse(captor1.getValue().getSqlSegment().contains("status ="));
        assertFalse(captor1.getValue().getSqlSegment().contains("start_time"));

        // 仅 status
        service.pageMyRecords(200L, 1, 20, null, 3, null, null);
        ArgumentCaptor<LambdaQueryWrapper> captor2 = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper, times(2)).selectPage(any(Page.class), captor2.capture());
        assertTrue(captor2.getValue().getSqlSegment().contains("status ="));
        assertFalse(captor2.getValue().getSqlSegment().contains("sport_type ="));

        // 仅 startDate（G11 R4：下界按 COALESCE(start_time, created_at) 活动时间口径）
        LocalDate start = LocalDate.of(2026, 10, 1);
        service.pageMyRecords(200L, 1, 20, null, null, start, null);
        ArgumentCaptor<LambdaQueryWrapper> captor3 = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper, times(3)).selectPage(any(Page.class), captor3.capture());
        assertTrue(captor3.getValue().getSqlSegment().contains("COALESCE(start_time, created_at) >="));
        assertFalse(captor3.getValue().getSqlSegment().contains("COALESCE(start_time, created_at) <="));

        // 仅 endDate
        LocalDate end = LocalDate.of(2026, 10, 5);
        service.pageMyRecords(200L, 1, 20, null, null, null, end);
        ArgumentCaptor<LambdaQueryWrapper> captor4 = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper, times(4)).selectPage(any(Page.class), captor4.capture());
        assertTrue(captor4.getValue().getSqlSegment().contains("COALESCE(start_time, created_at) <="));
        assertFalse(captor4.getValue().getSqlSegment().contains("COALESCE(start_time, created_at) >="));
    }

    /**
     * G11/TASK-260 R4 口径断言：日期过滤按 COALESCE(start_time, created_at) 归窗——
     * start_time=NULL 存量行（TASK-235 前旧数据）回退 created_at 过滤，
     * 与 myStats/GoalService 活动时间口径统一；裸 start_time 过滤会把存量 NULL 行整行漏掉。
     */
    @Test
    @SuppressWarnings("unchecked")
    void pageMyRecords_dateFilter_nullStartTimeFallsBackToCreatedAt() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        Page<SportRecord> mpPage = new Page<>(1, 20, 0);
        when(sportRecordMapper.selectPage(any(Page.class), any())).thenReturn(mpPage);

        LocalDate start = LocalDate.of(2026, 10, 1);
        service.pageMyRecords(200L, 1, 20, null, null, start, null);

        ArgumentCaptor<LambdaQueryWrapper> wrapper = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper).selectPage(any(Page.class), wrapper.capture());
        String sql = wrapper.getValue().getSqlSegment();
        assertTrue(sql.contains("COALESCE(start_time, created_at) >="),
                "G11：窗口下界必须按 COALESCE(start_time, created_at)（start_time=NULL 回退 created_at 归窗）：" + sql);
        assertFalse(sql.contains("start_time >="),
                "不得再用裸 start_time 过滤（存量 NULL 行整行漏窗）：" + sql);
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(start.atStartOfDay()),
                "窗口下界参数必须是 startDate 00:00:00");
    }

    /** TASK-224 R3：服务层非法 sportType → 抛 400（IllegalArgumentException） */
    @Test
    void pageMyRecords_illegalSportType_throwsIllegalArgument() {
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class,
                () -> service.pageMyRecords(200L, 1, 20, 99, null, null, null));
        assertEquals("非法运动类型：99", e.getMessage());
    }

    /** TASK-224 R3：服务层非法 status → 抛 400（IllegalArgumentException） */
    @Test
    void pageMyRecords_illegalStatus_throwsIllegalArgument() {
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class,
                () -> service.pageMyRecords(200L, 1, 20, null, 99, null, null));
        assertEquals("非法记录状态：99", e.getMessage());
    }

    /** TASK-224 R3：服务层 startDate > endDate → 抛 400（IllegalArgumentException） */
    @Test
    void pageMyRecords_startDateAfterEndDate_throwsIllegalArgument() {
        LocalDate start = LocalDate.of(2026, 10, 10);
        LocalDate end = LocalDate.of(2026, 10, 1);
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class,
                () -> service.pageMyRecords(200L, 1, 20, null, null, start, end));
        assertEquals("开始日期不能晚于结束日期", e.getMessage());
    }

    // ==================== 好友动态 feed（TASK-222 add-friend-feed） ====================

    /**
     * 红 R1：auth on feed 过滤即身份——候选归属人 = self ∪ friendIds（user_id IN），
     * 且可见性约束 user_id=self OR visibility ∈ {0,1}（本人任意、好友 PUBLIC/FRIENDS）。
     * 陌生人记录即使 PUBLIC 也不入 feed：feed 查询携带的候选作者集合不含陌生人。
     */
    @Test
    @SuppressWarnings("unchecked")
    void pageFeed_authOn_filtersSelfAndFriendAuthors() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        when(userApi.listFriendIds(200L))
                .thenReturn(Result.success(java.util.List.of(201L, 202L, 500L)));
        when(sportRecordMapper.selectPage(any(Page.class), any()))
                .thenReturn(new Page<SportRecord>(1, 20, 0));

        Page<FeedItemDTO> out = service.pageFeed(200L, 1, 20);

        assertEquals(0, out.getRecords().size());
        ArgumentCaptor<LambdaQueryWrapper> wrapper = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper).selectPage(any(Page.class), wrapper.capture());
        String segment = wrapper.getValue().getSqlSegment();
        assertTrue(segment.contains("user_id IN"), "feed 必须按候选作者集 user_id IN 过滤：" + segment);
        // 候选集 = self(200) ∪ 好友(201,202,500)；陌生人(如 999)不在其内
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(200L),
                "候选作者集必须含本人 user_id=200");
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(201L),
                "候选作者集必须含好友 201");
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(500L),
                "候选作者集必须含好友 500");
        verify(userApi).listFriendIds(200L);
    }

    /**
     * 红 R6：auth on 可见性约束——好友记录仅 PUBLIC/FRIENDS；feed wrapper 携带
     * 可见性 IN (0,1) 与「本人任意」的 or 分支，使 PRIVATE 好友记录 / 陌生人不入 feed。
     */
    @Test
    @SuppressWarnings("unchecked")
    void pageFeed_authOn_visibilityConstraint() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        when(userApi.listFriendIds(200L)).thenReturn(Result.success(java.util.List.of(201L)));
        when(sportRecordMapper.selectPage(any(Page.class), any()))
                .thenReturn(new Page<SportRecord>(1, 20, 0));

        service.pageFeed(200L, 1, 20);

        ArgumentCaptor<LambdaQueryWrapper> wrapper = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper).selectPage(any(Page.class), wrapper.capture());
        String segment = wrapper.getValue().getSqlSegment();
        assertTrue(segment.contains("visibility IN"), "可见性约束必须含 visibility IN (0,1)：" + segment);
        // 本人任意可见性：user_id=200 与 visibility 约束按 or 组织（segments 含 OR）
        assertTrue(segment.toUpperCase().contains("OR"), "本人任意可见性与好友可见性约束须 OR：" + segment);
    }

    /**
     * 红 R2/R4：auth on feed 组装——creator DESC 返回时，FeedItemDTO 载 Summary 全字段 +
     * authorUserId；昵称仅当页 distinct author 经 listUsersByIds 批量补齐。
     */
    @Test
    @SuppressWarnings("unchecked")
    void pageFeed_authOn_assemblesDtoWithNickname() {
        SportRecord own = rec(1L, 200L, 1, 0, "12.5");
        SportRecord friend = rec(2L, 201L, 2, 1, "20.0");
        Page<SportRecord> mpPage = new Page<>(1, 20, 2);
        mpPage.setRecords(java.util.List.of(friend, own)); // createdAt DESC
        when(userApi.listFriendIds(200L)).thenReturn(Result.success(java.util.List.of(201L)));
        when(sportRecordMapper.selectPage(any(Page.class), any())).thenReturn(mpPage);
        com.sportverify.api.user.dto.UserDTO u = new com.sportverify.api.user.dto.UserDTO();
        u.setId(201L);
        u.setNickname("B");
        // 当页 distinct author 顺序为 [201,200]（friend 先）；用 any 匹配批量拉取
        when(userApi.listUsersByIds(any()))
                .thenReturn(Result.success(java.util.List.of(u)));

        Page<FeedItemDTO> out = service.pageFeed(200L, 1, 20);

        assertEquals(2, out.getRecords().size());
        FeedItemDTO first = out.getRecords().get(0); // friend 先（createdAt DESC）
        assertEquals(2L, first.getId());
        assertEquals(2, first.getSportType()); // friend sportType=2
        assertEquals(RecordStatus.PASSED.getCode(), first.getStatus());
        assertEquals(Integer.valueOf(1), first.getVisibility(), "friend 节点可见性=FRIENDS(1)");
        assertEquals(201L, first.getAuthorUserId());
        assertEquals("B", first.getAuthorNickname());
        assertEquals(200L, out.getRecords().get(1).getAuthorUserId());
        ArgumentCaptor<java.util.List<Long>> idsCap = ArgumentCaptor.forClass(java.util.List.class);
        verify(userApi).listUsersByIds(idsCap.capture());
        List<Long> asked = idsCap.getValue();
        assertTrue(asked.contains(200L) && asked.contains(201L),
                "昵称批量拉取必须只含当页 distinct author（本人+好友）:" + asked);
    }

    /** 红 R4 fail-safe：昵称拉取软降级空 → authorNickname=null（web 回退 userId 字符串），不报错 */
    @Test
    @SuppressWarnings("unchecked")
    void pageFeed_nicknameFallback_null() {
        SportRecord own = rec(1L, 200L, 1, 0, "12.5");
        Page<SportRecord> mpPage = new Page<>(1, 20, 1);
        mpPage.setRecords(java.util.List.of(own));
        when(userApi.listFriendIds(200L)).thenReturn(Result.success(java.util.List.of()));
        when(sportRecordMapper.selectPage(any(Page.class), any())).thenReturn(mpPage);
        when(userApi.listUsersByIds(java.util.List.of(200L)))
                .thenReturn(Result.success(java.util.Collections.emptyList()));

        Page<FeedItemDTO> out = service.pageFeed(200L, 1, 20);

        assertNull(out.getRecords().get(0).getAuthorNickname());
        assertEquals(200L, out.getRecords().get(0).getAuthorUserId());
    }

    /**
     * 红 R3 fail-safe：user-service 不可用（listFriendIds 软降级空）→ feed 退化为仅本人。
     * 候选作者集合只含 self，查询仍执行（不崩）。
     */
    @Test
    @SuppressWarnings("unchecked")
    void pageFeed_userApiDown_degradesToSelfOnly() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        when(userApi.listFriendIds(200L)).thenThrow(new RuntimeException("熔断"));
        when(sportRecordMapper.selectPage(any(Page.class), any()))
                .thenReturn(new Page<SportRecord>(1, 20, 0));

        service.pageFeed(200L, 1, 20);

        // fail-safe：user-service 不可用仍执行 self 作用域 IN 查询（非全扫），不崩；
        // 候选作者集不含任何好友（friend 500 不出现），降级为仅本人。
        verify(userApi).listFriendIds(200L);
        ArgumentCaptor<LambdaQueryWrapper> wrapper = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper).selectPage(any(Page.class), wrapper.capture());
        String segment = wrapper.getValue().getSqlSegment();
        assertTrue(segment.contains("user_id IN"), "降级后仍须按候选作者集 user_id IN 过滤：" + segment);
        // 好友集空 → 候选只含本人：不出现好友 id 参数
        assertFalse(wrapper.getValue().getParamNameValuePairs().containsValue(500L),
                "好友不可用后候选集不得含好友 500");
        assertFalse(wrapper.getValue().getParamNameValuePairs().containsValue(201L),
                "好友不可用后候选集不得含好友 201");
    }

    /** 红 R2 degrade：caller=null → PUBLIC(0) 全站时间线（不区分归属），无好友/昵称调用 */
    @Test
    @SuppressWarnings("unchecked")
    void pageFeed_degrade_callerNull_publicOnly() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        when(sportRecordMapper.selectPage(any(Page.class), any()))
                .thenReturn(new Page<SportRecord>(1, 20, 0));

        service.pageFeed(null, 1, 20);

        ArgumentCaptor<LambdaQueryWrapper> wrapper = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper).selectPage(any(Page.class), wrapper.capture());
        String segment = wrapper.getValue().getSqlSegment();
        assertTrue(segment.contains("visibility =") || segment.contains("visibility =0"),
                "degrade 必须按 visibility=PUBLIC 过滤全站：" + segment);
        assertTrue(wrapper.getValue().getParamNameValuePairs().containsValue(0),
                "degrade 过滤值必须是 PUBLIC(0)");
        verifyNoInteractions(userApi);
    }

    /** R1 分页边界：page 下限 1、size 夹 [1,500]，与 /my 同款钳制 */
    @Test
    @SuppressWarnings("unchecked")
    void pageFeed_clampsPageAndSize() {
        when(sportRecordMapper.selectPage(any(Page.class), any()))
                .thenAnswer(inv -> {
                    Page<SportRecord> p = inv.getArgument(0);
                    return new Page<>(p.getCurrent(), p.getSize(), 0);
                });

        service.pageFeed(200L, 0, 501);
        service.pageFeed(200L, -5, 1);

        ArgumentCaptor<Page> pageArg = ArgumentCaptor.forClass(Page.class);
        verify(sportRecordMapper, times(2)).selectPage(pageArg.capture(), any());
        java.util.List<Page> pages = pageArg.getAllValues();
        assertEquals(1L, pages.get(0).getCurrent(), "page 下限 1");
        assertEquals(500L, pages.get(0).getSize(), "size cap 500");
        assertEquals(1L, pages.get(1).getCurrent(), "负 page 夹到 1");
        assertEquals(1L, pages.get(1).getSize(), "size 下限 1");
    }

    /** 构造 feed 测试记录（visibility 显式置入） */
    private SportRecord rec(Long id, Long userId, Integer sportType, Integer visibility, String dist) {
        SportRecord r = new SportRecord();
        r.setId(id);
        r.setUserId(userId);
        r.setSportType(sportType);
        r.setVisibility(visibility);
        r.setDistance(new BigDecimal(dist));
        r.setStatus(RecordStatus.PASSED.getCode());
        r.setCreatedAt(LocalDateTime.of(2026, 10, 1, 10, 0).plusSeconds(id));
        return r;
    }

    /** 记录详情：记录存在 → 拷贝返回 */
    @Test
    void getDto_copiesRecord() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setStatus(RecordStatus.PASSED.getCode());
        when(sportRecordMapper.selectById(1L)).thenReturn(record);

        var out = service.getDto(1L);

        assertEquals(1L, out.getId());
        assertEquals(RecordStatus.PASSED.getCode(), out.getStatus());
    }

    /** 查询类方法：记录不存在 → 3001（pagePoints/getDto 统一走该分支） */
    @Test
    void queryMethods_recordNotFound_throws() {
        when(sportRecordMapper.selectById(1L)).thenReturn(null);

        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), assertThrows(
                BizException.class, () -> service.pagePoints(1L, null, 1, 20)).getCode());
        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), assertThrows(
                BizException.class, () -> service.getDto(1L)).getCode());
    }

    // ==================== 记录详情与可见性修改（TASK-245 B22/B29） ====================

    /** B22 绿：归属人读详情基础指标 → 200，字段映射完整（含可见性） */
    @Test
    void getRecordDetail_owner_passes() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setSportType(2);
        record.setDistance(new BigDecimal("12.5"));
        record.setDuration(1800);
        record.setVisibility(1);
        record.setStatus(RecordStatus.PASSED.getCode());
        when(sportRecordMapper.selectById(1L)).thenReturn(record);

        SportRecordDTO out = service.getRecordDetail(1L, 100L);

        assertEquals(1L, out.getId());
        assertEquals(2, out.getSportType());
        assertEquals(new BigDecimal("12.5"), out.getDistance());
        assertEquals(Integer.valueOf(1800), out.getDuration());
        assertEquals(Integer.valueOf(1), out.getVisibility(), "详情必须携带可见性字段供前端渲染下拉");
    }

    /** B22 红：非归属人读详情 → 403（FORBIDDEN），不透出指标 */
    @Test
    void getRecordDetail_stranger_throwsForbidden() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        when(sportRecordMapper.selectById(1L)).thenReturn(record);

        BizException e = assertThrows(BizException.class, () -> service.getRecordDetail(1L, 999L));
        assertEquals(ResultCode.FORBIDDEN.getCode(), e.getCode());
    }

    /** B22 绿：caller=null（鉴权关闭降级态）读详情 → 放行 */
    @Test
    void getRecordDetail_callerNull_degradeAllowed() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        when(sportRecordMapper.selectById(1L)).thenReturn(record);

        SportRecordDTO out = service.getRecordDetail(1L, null);
        assertEquals(1L, out.getId());
    }

    /** B22 红：记录不存在 → 3001 */
    @Test
    void getRecordDetail_notFound_throws() {
        when(sportRecordMapper.selectById(1L)).thenReturn(null);
        BizException e = assertThrows(BizException.class, () -> service.getRecordDetail(1L, 100L));
        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), e.getCode());
    }

    /** B29 绿 + G2 R1：本人修改可见性（0/1/2 各一值）→ visibility 单列 UPDATE（update(null, wrapper)）持久化并返回详情 */
    @Test
    @SuppressWarnings("unchecked")
    void updateVisibility_owner_persists() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        for (Integer vis : new Integer[]{0, 1, 2}) {
            SportRecordMapper m = mock(SportRecordMapper.class);
            SportRecord record = new SportRecord();
            record.setId(1L);
            record.setUserId(100L);
            record.setVisibility((vis + 1) % 3);
            record.setVersion(0);
            when(m.selectByIdForUpdate(1L)).thenReturn(record);
            when(m.update(any(), any())).thenReturn(1);
            SportRecordService svc = new SportRecordService(m, trackPointMapper, trackPointArchiveMapper,
                    recordOutbox, verifyApi, userApi);

            SportRecordDTO out = svc.updateVisibility(100L, 1L, vis);

            assertEquals(Integer.valueOf(vis), out.getVisibility());
            ArgumentCaptor<LambdaUpdateWrapper> captor = ArgumentCaptor.forClass(LambdaUpdateWrapper.class);
            verify(m).update(isNull(), captor.capture());
            LambdaUpdateWrapper<SportRecord> wrapper = captor.getValue();
            String sqlSet = wrapper.getSqlSet();
            assertTrue(sqlSet.contains("visibility="), "SET 列必须是 visibility 单列：" + sqlSet);
            assertTrue(wrapper.getParamNameValuePairs().containsValue(vis),
                    "SET 值必须是目标可见性：" + wrapper.getParamNameValuePairs());
            assertTrue(wrapper.getSqlSegment().contains("id ="),
                    "WHERE 必须按主键定位：" + wrapper.getSqlSegment());
            verify(m, never()).updateById(any(SportRecord.class));
        }
    }

    /**
     * G2 R1 并发语义（mock 承载，真实毫秒级双线程竞态不强制——spec §5.1）：selectById 读到
     * VERIFYING/v1 旧快照的瞬间，verify statusCallback 已把真行乐观锁迁移为 PASSED/v2——
     * 旧实现整行 updateById 会把旧 status/version 盖回真行（状态机回退破窗）；
     * 修后断言：发出的 UPDATE 的 SET 列不含 status/version、实体旧快照零改动、不触 updateById。
     */
    @Test
    @SuppressWarnings("unchecked")
    void updateVisibility_staleSnapshot_doesNotOverwriteStatusVersion() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        SportRecord stale = new SportRecord();
        stale.setId(7L);
        stale.setUserId(100L);
        stale.setStatus(RecordStatus.VERIFYING.getCode());
        stale.setVersion(1);
        stale.setVisibility(0);
        when(sportRecordMapper.selectByIdForUpdate(7L)).thenReturn(stale);
        when(sportRecordMapper.update(any(), any())).thenReturn(1);

        SportRecordDTO out = service.updateVisibility(100L, 7L, 1);

        assertEquals(Integer.valueOf(1), out.getVisibility());
        // 状态保持现值，版本原子递增，并追加独立的可见性事件。
        assertEquals(RecordStatus.VERIFYING.getCode(), stale.getStatus());
        assertEquals(Integer.valueOf(2), stale.getVersion());
        assertEquals(Integer.valueOf(1), stale.getVisibility());
        verify(recordOutbox).appendVisibility(7L, 100L, 2, RecordStatus.VERIFYING.getCode());
        ArgumentCaptor<LambdaUpdateWrapper> captor = ArgumentCaptor.forClass(LambdaUpdateWrapper.class);
        verify(sportRecordMapper).update(isNull(), captor.capture());
        String sqlSet = captor.getValue().getSqlSet();
        assertTrue(sqlSet.contains("visibility="), "SET 列必须是 visibility 单列：" + sqlSet);
        assertFalse(sqlSet.contains("status"), "SET 列不得含 status（旧快照不得覆盖状态机字段）：" + sqlSet);
        assertTrue(sqlSet.contains("version = version + 1"), "版本只允许原子递增");
        verify(sportRecordMapper, never()).updateById(any(SportRecord.class));
    }

    /** B29 红：非归属人修改可见性 → 403，不落库（update/updateById 均不触发） */
    @Test
    void updateVisibility_stranger_throwsForbidden() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        when(sportRecordMapper.selectByIdForUpdate(1L)).thenReturn(record);

        BizException e = assertThrows(BizException.class, () -> service.updateVisibility(999L, 1L, 1));
        assertEquals(ResultCode.FORBIDDEN.getCode(), e.getCode());
        verify(sportRecordMapper, never()).update(any(), any());
        verify(sportRecordMapper, never()).updateById(any(SportRecord.class));
    }

    /** B29 红：非法可见性（非 0/1/2）→ IllegalArgumentException（映射 400），不落库（update/updateById 均不触发） */
    @Test
    void updateVisibility_outOfRange_throwsIllegalArgument() {
        for (Integer vis : new Integer[]{null, 3, 99, -1}) {
            IllegalArgumentException e = assertThrows(IllegalArgumentException.class,
                    () -> service.updateVisibility(100L, 1L, vis));
            assertEquals("非法可见性：" + vis, e.getMessage());
        }
        verify(sportRecordMapper, never()).update(any(), any());
        verify(sportRecordMapper, never()).updateById(any(SportRecord.class));
    }

    /** B29 红：记录不存在 → 3001 */
    @Test
    void updateVisibility_notFound_throws() {
        when(sportRecordMapper.selectByIdForUpdate(1L)).thenReturn(null);
        BizException e = assertThrows(BizException.class, () -> service.updateVisibility(100L, 1L, 1));
        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), e.getCode());
    }

    // ==================== 申诉逆向追踪（TASK-245 B26） ====================

    /** B26 绿：status=APPEALING(4) → 申诉进度 PENDING（已提交待复核） */
    @Test
    void getAppeal_appealing_pending() {
        SportRecord record = new SportRecord();
        record.setId(5L);
        record.setUserId(200L);
        record.setStatus(RecordStatus.APPEALING.getCode());
        when(sportRecordMapper.selectById(5L)).thenReturn(record);

        AppealDTO out = service.getAppeal(5L, 200L);

        assertEquals(5L, out.getRecordId());
        assertEquals(200L, out.getUserId());
        assertEquals(com.sportverify.api.verify.AppealStatus.PENDING.getCode(), out.getStatus());
    }

    /** B26 绿：status=RE_PASSED(5) → 申诉终判改判通过（RE_PASSED） */
    @Test
    void getAppeal_rePassed_passed() {
        SportRecord record = new SportRecord();
        record.setId(5L);
        record.setUserId(200L);
        record.setStatus(RecordStatus.RE_PASSED.getCode());
        when(sportRecordMapper.selectById(5L)).thenReturn(record);

        AppealDTO out = service.getAppeal(5L, 200L);

        assertEquals(com.sportverify.api.verify.AppealStatus.RE_PASSED.getCode(), out.getStatus());
    }

    /** B26 绿：status=RE_CONFIRMED(6) → 申诉终判维持拒绝（RE_CONFIRMED） */
    @Test
    void getAppeal_reConfirmed_rejected() {
        SportRecord record = new SportRecord();
        record.setId(5L);
        record.setUserId(200L);
        record.setStatus(RecordStatus.RE_CONFIRMED.getCode());
        when(sportRecordMapper.selectById(5L)).thenReturn(record);

        AppealDTO out = service.getAppeal(5L, 200L);

        assertEquals(com.sportverify.api.verify.AppealStatus.RE_CONFIRMED.getCode(), out.getStatus());
    }

    /** B26 绿：无申诉状态（如 PASSED）→ status=null（「无申诉」信号，前端据此可正常提交） */
    @Test
    void getAppeal_noAppeal_nullStatus() {
        SportRecord record = new SportRecord();
        record.setId(5L);
        record.setUserId(200L);
        record.setStatus(RecordStatus.PASSED.getCode());
        when(sportRecordMapper.selectById(5L)).thenReturn(record);

        AppealDTO out = service.getAppeal(5L, 200L);
        assertNull(out.getStatus());
    }

    /** B26 红：非归属人查申诉 → 403 */
    @Test
    void getAppeal_stranger_throwsForbidden() {
        SportRecord record = new SportRecord();
        record.setId(5L);
        record.setUserId(200L);
        when(sportRecordMapper.selectById(5L)).thenReturn(record);

        BizException e = assertThrows(BizException.class, () -> service.getAppeal(5L, 100L));
        assertEquals(ResultCode.FORBIDDEN.getCode(), e.getCode());
    }

    /** B26 红：记录不存在 → 3001 */
    @Test
    void getAppeal_notFound_throws() {
        when(sportRecordMapper.selectById(5L)).thenReturn(null);
        BizException e = assertThrows(BizException.class, () -> service.getAppeal(5L, 200L));
        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), e.getCode());
    }

    // ==================== 冷热路由与申诉防线（TASK-175） ====================

    /** 冷热路由判别式：archived=1 → pagePoints 走归档分页（selectPage），热表不被访问 */
    @Test
    @SuppressWarnings("unchecked")
    void pagePoints_archivedRecord_readsArchiveTable() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setArchived(1);
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        TrackPointArchive arch = new TrackPointArchive();
        arch.setId(9L);
        arch.setRecordId(1L);
        arch.setUserId(100L);
        arch.setSeq(2);
        Page<TrackPointArchive> archPage = new Page<>(1, 20, 1);
        archPage.setRecords(List.of(arch));
        when(trackPointArchiveMapper.selectPage(any(Page.class), any())).thenReturn(archPage);

        var out = service.pagePoints(1L, 100L, 1, 20);

        assertEquals(1, out.getTotal());
        assertEquals(1, out.getRecords().size());
        assertEquals(2, out.getRecords().get(0).getSeq());
        verify(trackPointArchiveMapper).selectPage(any(Page.class), any());
        verify(trackPointMapper, never()).selectPage(any(Page.class), any());
    }

    /** 内部快照按当前标志读取归档轨迹，保留重查已核验记录的能力。 */
    @Test
    void getRecordWithPoints_readsArchivedTrajectoryWhenFlagged() {
        SportRecord record = new SportRecord();
        record.setId(1L);
        record.setUserId(100L);
        record.setStatus(RecordStatus.PASSED.getCode());
        record.setArchived(1);
        when(sportRecordMapper.selectById(1L)).thenReturn(record);
        TrackPointArchive tp = new TrackPointArchive();
        tp.setSeq(1);
        when(trackPointArchiveMapper.selectList(any())).thenReturn(List.of(tp));

        RecordWithPointsDTO out = service.getRecordWithPoints(1L);

        assertEquals(1, out.getPoints().size());
        verify(trackPointArchiveMapper).selectList(any());
        verifyNoInteractions(trackPointMapper);
    }

    /** 申诉防线判别式：可申诉终态（REJECTED）但 archived=1 → 3003，状态机不迁移、不建申诉单 */
    @Test
    void submitAppeal_archivedRecord_rejected() {
        SportRecord record = new SportRecord();
        record.setId(5L);
        record.setUserId(200L);
        record.setStatus(RecordStatus.REJECTED.getCode());
        record.setArchived(1);
        when(sportRecordMapper.selectByIdForUpdate(5L)).thenReturn(record);

        BizException e = assertThrows(BizException.class, () -> service.appeal(5L, 200L, "理由"));
        assertEquals(ResultCode.RECORD_STATUS_INVALID.getCode(), e.getCode());
        verifyNoInteractions(recordOutbox, verifyApi);
    }

    // ==================== 连续打卡（TASK-220） ====================

    /**
     * R2 判别式：myStreak 以单列投影 selectList 查询——
     * (a) 归属过滤 user_id=200；(b) status 过滤恰为通过终态集 {PASSED(2), RE_PASSED(5)}
     * （captor 参数值集精确断言，非通过终态值不得混入）；(c) createdAt 映射自然日且同日去重；
     * (d) 输出由真实 StreakCalculator 对固定日期（相对服务器时钟 today）计算：今日/昨日/前日
     * 三条（含同日第二条）→ current=3、longest=3。
     */
    @Test
    @SuppressWarnings("unchecked")
    void myStreak_filtersPassedStatuses_mapsDates_computesStreak() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        LocalDate today = LocalDate.now();
        SportRecord today1 = new SportRecord();
        today1.setUserId(200L);
        today1.setStatus(RecordStatus.PASSED.getCode());
        today1.setCreatedAt(today.atTime(9, 0));
        SportRecord today2 = new SportRecord(); // 同日第二条：去重后只算一天
        today2.setUserId(200L);
        today2.setStatus(RecordStatus.PASSED.getCode());
        today2.setCreatedAt(today.atTime(22, 0));
        SportRecord yesterday = new SportRecord();
        yesterday.setUserId(200L);
        yesterday.setStatus(RecordStatus.RE_PASSED.getCode());
        yesterday.setCreatedAt(today.minusDays(1).atTime(8, 0));
        SportRecord before = new SportRecord(); // today-2：与今昨构成连续 3 天
        before.setUserId(200L);
        before.setStatus(RecordStatus.PASSED.getCode());
        before.setCreatedAt(today.minusDays(2).atTime(8, 0));
        SportRecord rejected = new SportRecord(); // 非通过终态：必须被 status 过滤剔除
        rejected.setUserId(200L);
        rejected.setStatus(RecordStatus.REJECTED.getCode());
        rejected.setCreatedAt(today.atTime(7, 0));
        when(sportRecordMapper.selectList(any())).thenReturn(List.of(today1, today2, yesterday, before, rejected));

        MyStreakDTO out = service.myStreak(200L);

        assertEquals(3, out.getCurrent(), "今日/昨日/前日连续 → current=3（同日去重不得计 4）");
        assertEquals(3, out.getLongest(), "历史最长连续段 = 3");
        ArgumentCaptor<LambdaQueryWrapper> wrapper = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper).selectList(wrapper.capture());
        String segment = wrapper.getValue().getSqlSegment();
        assertTrue(segment.contains("user_id ="), "归属即身份：查询必须带 user_id 过滤：" + segment);
        assertTrue(segment.contains("IN"), "必须按状态集合过滤（in）：" + segment);
        java.util.Set<Object> paramValues = new java.util.HashSet<>(
                wrapper.getValue().getParamNameValuePairs().values());
        assertEquals(new java.util.HashSet<>(java.util.Arrays.asList(200L,
                        RecordStatus.PASSED.getCode(), RecordStatus.RE_PASSED.getCode())),
                paramValues, "status 过滤参数值必须恰为 {PASSED, RE_PASSED}，不得混入其他状态");
    }

    /**
     * TASK-235 时间口径判别式：myStreak 归自然日优先取 startTime、null 回退 createdAt——
     * 离线补传（活动前日、上传今日）与跨零点上传（活动 23:50 昨日、上传 00:10 今日）
     * 一律按运动开始时间断签，不再按上传时间误判；输出由真实 StreakCalculator 计算连续天数。
     */
    @Test
    @SuppressWarnings("unchecked")
    void myStreak_prefersStartTime_overCreatedAt() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        LocalDate today = LocalDate.now();
        SportRecord crossMidnight = new SportRecord(); // 活动 23:50 昨日、上传 00:10 今日 → 归昨日
        crossMidnight.setUserId(200L);
        crossMidnight.setStatus(RecordStatus.PASSED.getCode());
        crossMidnight.setStartTime(today.minusDays(1).atTime(23, 50));
        crossMidnight.setCreatedAt(today.atTime(0, 10));
        SportRecord todayRun = new SportRecord();
        todayRun.setUserId(200L);
        todayRun.setStatus(RecordStatus.PASSED.getCode());
        todayRun.setStartTime(today.atTime(8, 0));
        todayRun.setCreatedAt(today.atTime(8, 5));
        SportRecord backfill = new SportRecord(); // 离线补传：活动前日、上传今日 → 归前日
        backfill.setUserId(200L);
        backfill.setStatus(RecordStatus.RE_PASSED.getCode());
        backfill.setStartTime(today.minusDays(2).atTime(7, 0));
        backfill.setCreatedAt(today.atTime(9, 0));
        SportRecord noStartTime = new SportRecord(); // startTime null → 回退 createdAt
        noStartTime.setUserId(200L);
        noStartTime.setStatus(RecordStatus.PASSED.getCode());
        noStartTime.setCreatedAt(today.minusDays(3).atTime(8, 0));
        when(sportRecordMapper.selectList(any())).thenReturn(
                List.of(crossMidnight, todayRun, backfill, noStartTime));

        MyStreakDTO out = service.myStreak(200L);

        assertEquals(4, out.getCurrent(),
                "跨零点归昨日/今日/补传归前日/回退归前前日 → 连续 4 天（不得按上传时间误断签）");
        assertEquals(4, out.getLongest());
    }

    // ==================== 个人核心统计 my/stats（TASK-231） ====================

    /** 统计聚合用行（归属人固定 200；distance/status/createdAt 为统计口径三要素） */
    private SportRecord statsRow(Integer status, String distance, LocalDateTime createdAt) {
        SportRecord row = new SportRecord();
        row.setUserId(200L);
        row.setStatus(status);
        row.setDistance(distance == null ? null : new BigDecimal(distance));
        row.setCreatedAt(createdAt);
        return row;
    }

    /**
     * R1/R2 判别式（TASK-232 SQL 聚合下推 + TASK-235 时间口径对齐）——全量指标由单行聚合查询承担、
     * 日粒度由 COALESCE(start_time, created_at) 活动时间窗投影承担，不再把该用户全部记录拉到 JVM：
     * (a) 聚合入参恰为 user_id=200 与通过终态码集 {PASSED(2), RE_PASSED(5)}（与 RecordStatus 枚举同源）；
     * (b) 窗口按本人、通过终态与 COALESCE(start_time, created_at) >= today-29 00:00 查询
     *     （TASK-235：窗口下界由 created_at 改为活动时间口径，与 TASK-234 目标服务统一，
     *     离线补传/跨零点上传记录按运动时间归日；时间窗收窄，窗口外行不进日粒度）；
     * (c) 下推判别式：全量指标由 selectAggByUserId 恰一次承担，日粒度仅窗口收窄投影
     *     （不再全量拉取；selectList 只投影窗口行）；
     * (d) totalCount/totalDistance/passCount/passRate 覆盖历史窗口，里程只计通过终态；
     * (e) dailyDistances 恒 30 键且升序，优先累计核定距离，历史空值回退申报值，核定零值保留；
     * (f) 防御性：投影行时间锚点（start_time/created_at 均 null）为 null 时跳过，不抛 NPE。
     */
    @Test
    @SuppressWarnings("unchecked")
    void myStats_countsAllRecordsAndAggregatesPassedDistance() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        LocalDate today = LocalDate.now();
        SportRecord passedToday = statsRow(RecordStatus.PASSED.getCode(), "3.5", today.atTime(7, 0));
        passedToday.setVerifiedDistanceKm(new BigDecimal("2.25"));
        SportRecord rePassedToday = statsRow(RecordStatus.RE_PASSED.getCode(), "1.5", today.atTime(20, 0));
        SportRecord passedYesterday = statsRow(RecordStatus.PASSED.getCode(), "4.0", today.minusDays(1).atTime(8, 0));
        passedYesterday.setVerifiedDistanceKm(BigDecimal.ZERO);
        SportRecord windowEdge = statsRow(RecordStatus.PASSED.getCode(), "5.0", today.minusDays(29).atTime(8, 0));

        RecordAggDTO agg = new RecordAggDTO();
        agg.setTotalCount(8L);
        agg.setTotalDistance(new BigDecimal("14.75"));
        agg.setPassCount(5L);
        when(sportRecordMapper.selectAggByUserId(any(), any())).thenReturn(agg);

        // 近 30 天窗口投影（服务端按 COALESCE(start_time, created_at) >= windowStart 排除窗口外行；
        // 时间锚点缺失（start_time 与 created_at 均 null）的行必须被跳过）
        SportRecord noAnchorRow = statsRow(RecordStatus.PASSED.getCode(), "6.0", null);
        when(sportRecordMapper.selectList(any()))
                .thenReturn(List.of(passedToday, rePassedToday, passedYesterday, windowEdge, noAnchorRow));

        MyStatsDTO out = service.myStats(200L);

        assertEquals(8L, out.getTotalCount(), "totalCount 取 DB 单行聚合（覆盖全量记录，含窗口外）");
        assertEquals(new BigDecimal("14.75"), out.getTotalDistance(), "总里程取数据库单行聚合结果");
        assertEquals(5L, out.getPassCount(), "passCount 取 DB 端 CASE 聚合：仅 PASSED×4 + RE_PASSED×1");
        assertEquals("62.5%", out.getPassRate(), "5/8 = 62.5%（一位小数）");

        java.util.Map<String, BigDecimal> daily = out.getDailyDistances();
        assertEquals(30, daily.size(), "近 30 天窗口恒 30 键");
        assertEquals(today.minusDays(29).toString(), daily.keySet().iterator().next(), "键按日期升序");
        assertEquals(today.toString(), new java.util.ArrayList<>(daily.keySet()).get(29), "窗口右端为今日");
        assertEquals(new BigDecimal("3.75"), daily.get(today.toString()),
                "同日累加初审核定值 2.25 与历史复审申报回退值 1.5");
        assertEquals(new BigDecimal("0.00"), daily.get(today.minusDays(1).toString()), "核定 0 保留");
        assertEquals(new BigDecimal("5.00"), daily.get(today.minusDays(29).toString()));
        assertEquals(new BigDecimal("0.00"), daily.get(today.minusDays(2).toString()), "无记录日补 0");
        assertNull(daily.get(today.minusDays(30).toString()), "窗口外记录不进日粒度（仍计入总量）");

        // (a) 单行聚合入参：归属人 + 通过终态码集（枚举同源，不得硬编码漂移）
        ArgumentCaptor<List<Integer>> statusCaptor = ArgumentCaptor.forClass(List.class);
        verify(sportRecordMapper).selectAggByUserId(eq(200L), statusCaptor.capture());
        assertEquals(List.of(RecordStatus.PASSED.getCode(), RecordStatus.RE_PASSED.getCode()),
                statusCaptor.getValue(), "通过终态码集必须与 RecordStatus 枚举同源（PASSED/RE_PASSED）");

        // (b) 窗口入参（TASK-235 活动时间口径）：归属人 + COALESCE(start_time, created_at) >= 今日-29 00:00
        @SuppressWarnings("unchecked")
        ArgumentCaptor<LambdaQueryWrapper<SportRecord>> windowCaptor = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper).selectList(windowCaptor.capture());
        String windowSegment = windowCaptor.getValue().getSqlSegment();
        assertTrue(windowSegment.contains("user_id ="), "日粒度窗口必须按归属人过滤：" + windowSegment);
        assertTrue(windowSegment.contains("status IN"), "日粒度只查询通过终态：" + windowSegment);
        assertTrue(windowCaptor.getValue().getSqlSelect().contains("verified_distance_km"), "日粒度投影核定距离");
        assertTrue(windowSegment.contains("COALESCE"),
                "窗口下界必须按活动时间口径（COALESCE(start_time, created_at)）：" + windowSegment);
        assertTrue(windowSegment.contains("start_time"), "窗口下界必须读 start_time：" + windowSegment);
        assertTrue(windowSegment.contains("created_at"), "窗口下界必须回退 created_at：" + windowSegment);
        java.util.Collection<Object> windowParams = windowCaptor.getValue().getParamNameValuePairs().values();
        assertTrue(windowParams.containsAll(statusCaptor.getValue()), "日粒度与全量统计使用相同的通过终态");
        assertTrue(windowParams.contains(today.minusDays(29).atStartOfDay()),
                "窗口下界参数 = 今日-29 00:00（30 键窗口起点），实测=" + windowParams);

        // (c) 下推判别式：全量指标仍由 DB 单行聚合承担（恰一次），日粒度仅窗口收窄投影
        //     （不再全量拉取用户全部记录；窗口按 COALESCE 活动时间收窄，非全表行投影）
        verify(sportRecordMapper, times(1)).selectAggByUserId(eq(200L), any());
        verify(sportRecordMapper, times(1)).selectList(any());
    }

    /** R2 空态：无记录 → totalCount/passCount 为 0、总里程 0.00、passRate="0%"、日粒度仍 30 键全 0 */
    @Test
    void myStats_emptyReturnsZeroStatsWithFullDailyWindow() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        RecordAggDTO emptyAgg = new RecordAggDTO();
        emptyAgg.setTotalCount(0L);
        emptyAgg.setTotalDistance(BigDecimal.ZERO);
        emptyAgg.setPassCount(0L);
        when(sportRecordMapper.selectAggByUserId(any(), any())).thenReturn(emptyAgg);
        when(sportRecordMapper.selectList(any())).thenReturn(List.of());

        MyStatsDTO out = service.myStats(200L);

        assertEquals(0L, out.getTotalCount());
        assertEquals(new BigDecimal("0.00"), out.getTotalDistance());
        assertEquals(0L, out.getPassCount());
        assertEquals("0%", out.getPassRate(), "无记录时通过率为 0%（非 0.0%）");
        assertEquals(30, out.getDailyDistances().size());
        assertTrue(out.getDailyDistances().values().stream()
                        .allMatch(v -> v.compareTo(BigDecimal.ZERO) == 0),
                "无记录时窗口内每日里程全为 0.00");
    }

    /** R3 防御性：聚合行缺失（null）时回退零值，不抛 NPE，日粒度仍为完整 30 键 */
    @Test
    void myStats_nullAggregateRowFallsBackToZero() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        when(sportRecordMapper.selectAggByUserId(any(), any())).thenReturn(null);
        when(sportRecordMapper.selectList(any())).thenReturn(List.of());

        MyStatsDTO out = service.myStats(200L);

        assertEquals(0L, out.getTotalCount());
        assertEquals(new BigDecimal("0.00"), out.getTotalDistance());
        assertEquals(0L, out.getPassCount());
        assertEquals("0%", out.getPassRate());
        assertEquals(30, out.getDailyDistances().size());
    }

    /**
     * TASK-235 日粒度时间口径判别式：窗口行按 startTime 归自然日（null 回退 createdAt）——
     * 跨零点记录（startTime 昨日 23:50、createdAt 今日 00:10）归昨日；离线补传
     * （startTime 前日、createdAt 今日）归前日；startTime 缺失回退 createdAt 归今日。
     */
    @Test
    @SuppressWarnings("unchecked")
    void myStats_dailyWindow_prefersStartTime() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        LocalDate today = LocalDate.now();
        RecordAggDTO agg = new RecordAggDTO();
        agg.setTotalCount(3L);
        agg.setTotalDistance(new BigDecimal("10.00"));
        agg.setPassCount(3L);
        when(sportRecordMapper.selectAggByUserId(any(), any())).thenReturn(agg);

        SportRecord crossMidnight = new SportRecord(); // startTime 昨日 23:50、createdAt 今日 00:10
        crossMidnight.setUserId(200L);
        crossMidnight.setDistance(new BigDecimal("5.00"));
        crossMidnight.setStartTime(today.minusDays(1).atTime(23, 50));
        crossMidnight.setCreatedAt(today.atTime(0, 10));
        SportRecord backfill = new SportRecord(); // 离线补传：startTime 前日、createdAt 今日
        backfill.setUserId(200L);
        backfill.setDistance(new BigDecimal("2.00"));
        backfill.setStartTime(today.minusDays(2).atTime(7, 0));
        backfill.setCreatedAt(today.atTime(9, 0));
        SportRecord noStartTime = new SportRecord(); // startTime null → 回退 createdAt
        noStartTime.setUserId(200L);
        noStartTime.setDistance(new BigDecimal("3.00"));
        noStartTime.setCreatedAt(today.atTime(8, 0));
        when(sportRecordMapper.selectList(any())).thenReturn(List.of(crossMidnight, backfill, noStartTime));

        MyStatsDTO out = service.myStats(200L);

        assertEquals(new BigDecimal("5.00"), out.getDailyDistances().get(today.minusDays(1).toString()),
                "跨零点记录按 startTime 归昨日，不得误记今日");
        assertEquals(new BigDecimal("2.00"), out.getDailyDistances().get(today.minusDays(2).toString()),
                "离线补传按 startTime 归前日，不得误记今日");
        assertEquals(new BigDecimal("3.00"), out.getDailyDistances().get(today.toString()),
                "startTime null 回退 createdAt 归今日");
        assertEquals(new BigDecimal("0.00"), out.getDailyDistances().get(today.minusDays(3).toString()),
                "其余日期无记录补 0");
    }

    // ==================== 记录删除级联与缓存清理（TASK-223） ====================

    /** R2/R3: 级联恰四表 + afterCommit 清理缓存 */
    @Test
    @SuppressWarnings("unchecked")
    void deleteRecord_cascadesAllFourTablesAndCleansCacheAfterCommit() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), TrackPoint.class);
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), TrackPointArchive.class);

        SportRecord record = new SportRecord();
        record.setId(100L);
        record.setUserId(200L);
        record.setVersion(0);
        when(sportRecordMapper.selectByIdForUpdate(100L)).thenReturn(record);

        inTx(() -> service.deleteRecord(200L, 100L), true);

        // 1. track_point 条件删除
        ArgumentCaptor<LambdaQueryWrapper<TrackPoint>> tpCaptor = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(trackPointMapper).delete(tpCaptor.capture());
        assertTrue(tpCaptor.getValue().getSqlSegment().contains("record_id ="));
        assertTrue(tpCaptor.getValue().getSqlSegment().contains("user_id ="));

        // 2. track_point_archive 条件删除
        ArgumentCaptor<LambdaQueryWrapper<TrackPointArchive>> tpaCaptor = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(trackPointArchiveMapper).delete(tpaCaptor.capture());
        assertTrue(tpaCaptor.getValue().getSqlSegment().contains("record_id ="));
        assertTrue(tpaCaptor.getValue().getSqlSegment().contains("user_id ="));

        // 3. record_like DB 行删除
        verify(recordLikeMapper).deleteByRecordId(100L);

        // 4. sport_record 条件删除
        ArgumentCaptor<LambdaQueryWrapper<SportRecord>> srCaptor = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(sportRecordMapper).delete(srCaptor.capture());
        assertTrue(srCaptor.getValue().getSqlSegment().contains("id ="));
        assertTrue(srCaptor.getValue().getSqlSegment().contains("user_id ="));

        // 5. Redis 缓存清理
        verify(recordLikeService).cleanupCache(100L);
    }

    /** R1: 非 owner 删除抛 1002 FORBIDDEN，零 DB 删除 */
    @Test
    void deleteRecord_forbiddenWhenCallerNotOwner() {
        SportRecord record = new SportRecord();
        record.setId(100L);
        record.setUserId(200L);
        record.setVersion(0);
        when(sportRecordMapper.selectByIdForUpdate(100L)).thenReturn(record);

        BizException e = assertThrows(BizException.class,
                () -> service.deleteRecord(999L, 100L));
        assertEquals(ResultCode.FORBIDDEN.getCode(), e.getCode());

        verify(sportRecordMapper, never()).delete(any());
        verify(trackPointMapper, never()).delete(any());
        verify(trackPointArchiveMapper, never()).delete(any());
        verify(recordLikeMapper, never()).deleteByRecordId(anyLong());
        verify(recordLikeService, never()).cleanupCache(anyLong());
        verifyNoInteractions(leaderboardApi);
    }

    /** R1: 不存在抛 3001 RECORD_NOT_FOUND，零 DB 删除 */
    @Test
    void deleteRecord_notFoundWhenRecordDoesNotExist() {
        when(sportRecordMapper.selectByIdForUpdate(100L)).thenReturn(null);

        BizException e = assertThrows(BizException.class,
                () -> service.deleteRecord(200L, 100L));
        assertEquals(ResultCode.RECORD_NOT_FOUND.getCode(), e.getCode());

        verify(sportRecordMapper, never()).delete(any());
        verify(trackPointMapper, never()).delete(any());
        verify(trackPointArchiveMapper, never()).delete(any());
        verify(recordLikeMapper, never()).deleteByRecordId(anyLong());
        verify(recordLikeService, never()).cleanupCache(anyLong());
        verifyNoInteractions(leaderboardApi);
    }

    /** R3: Redis 缓存清理抛异常时，不阻断删除、不抛出异常 */
    @Test
    void deleteRecord_toleratesRedisCleanupFailure() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), TrackPoint.class);
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), TrackPointArchive.class);

        SportRecord record = new SportRecord();
        record.setId(100L);
        record.setUserId(200L);
        record.setVersion(0);
        when(sportRecordMapper.selectByIdForUpdate(100L)).thenReturn(record);
        org.mockito.Mockito.doThrow(new RuntimeException("Redis connection error"))
                .when(recordLikeService).cleanupCache(100L);

        // afterCommit 中抛出异常被吞并留证，正常完成
        inTx(() -> service.deleteRecord(200L, 100L), true);

        verify(sportRecordMapper).delete(any());
        verify(recordLikeMapper).deleteByRecordId(100L);
        verify(recordLikeService).cleanupCache(100L);
    }

    // ==================== 删除后榜单贡献回撤（TASK-223 D1） ====================

    /** D1: 回撤只在事务提交后触发——事务内（afterCommit 前）零调用，通知的是已提交的删除 */
    @Test
    void deleteRecord_doesNotRollbackLeaderboardBeforeCommit() {
        initDeleteTableInfo();
        SportRecord record = new SportRecord();
        record.setId(100L);
        record.setUserId(200L);
        record.setVersion(0);
        when(sportRecordMapper.selectByIdForUpdate(100L)).thenReturn(record);

        inTx(() -> service.deleteRecord(200L, 100L), false);

        verify(leaderboardApi, never()).rollbackContribution(anyLong());
    }

    /** D1: afterCommit 内 best-effort 通知 leaderboard-service 回撤该记录里程贡献 */
    @Test
    void deleteRecord_rollsBackLeaderboardContributionAfterCommit() {
        initDeleteTableInfo();
        SportRecord record = new SportRecord();
        record.setId(100L);
        record.setUserId(200L);
        record.setVersion(0);
        when(sportRecordMapper.selectByIdForUpdate(100L)).thenReturn(record);

        inTx(() -> service.deleteRecord(200L, 100L), true);

        verify(leaderboardApi).rollbackContribution(100L);
        // 删除本身仍已完成（回撤不改变本地删除语义）
        verify(sportRecordMapper).delete(any());
    }

    /** D1: 回撤失败（leaderboard 熔断降级 4008 / 锁竞争超时）被吞并留证，不回滚删除、不抛出 */
    @Test
    void deleteRecord_toleratesLeaderboardRollbackFailure() {
        initDeleteTableInfo();
        SportRecord record = new SportRecord();
        record.setId(100L);
        record.setUserId(200L);
        record.setVersion(0);
        when(sportRecordMapper.selectByIdForUpdate(100L)).thenReturn(record);
        doThrow(new BizException(ResultCode.LEADERBOARD_SERVICE_UNAVAILABLE, "榜单服务不可用：rollbackContribution"))
                .when(leaderboardApi).rollbackContribution(100L);

        // afterCommit 中异常被吞并留证，正常完成
        inTx(() -> service.deleteRecord(200L, 100L), true);

        verify(leaderboardApi).rollbackContribution(100L);
        verify(sportRecordMapper).delete(any());
        verify(recordLikeMapper).deleteByRecordId(100L);
    }

    /** D1: 回撤抛运行时异常（网络/序列化故障）同样不阻断删除 */
    @Test
    void deleteRecord_toleratesLeaderboardRollbackRuntimeFailure() {
        initDeleteTableInfo();
        SportRecord record = new SportRecord();
        record.setId(100L);
        record.setUserId(200L);
        record.setVersion(0);
        when(sportRecordMapper.selectByIdForUpdate(100L)).thenReturn(record);
        doThrow(new RuntimeException("connection reset")).when(leaderboardApi).rollbackContribution(100L);

        inTx(() -> service.deleteRecord(200L, 100L), true);

        verify(leaderboardApi).rollbackContribution(100L);
        verify(sportRecordMapper).delete(any());
    }

    /** D1: 无事务同步上下文（直接调用）时立即回撤，镜像缓存清理的 else 分支 */
    @Test
    void deleteRecord_rollsBackLeaderboardWithoutTransactionSynchronization() {
        initDeleteTableInfo();
        SportRecord record = new SportRecord();
        record.setId(100L);
        record.setUserId(200L);
        record.setVersion(0);
        when(sportRecordMapper.selectByIdForUpdate(100L)).thenReturn(record);

        service.deleteRecord(200L, 100L);

        verify(leaderboardApi).rollbackContribution(100L);
    }

    /** 删除路径所需的 MyBatis-Plus 表信息（LambdaQueryWrapper 列名解析） */
    private void initDeleteTableInfo() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), SportRecord.class);
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), TrackPoint.class);
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), ""), TrackPointArchive.class);
    }
}
