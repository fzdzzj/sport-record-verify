package com.sportverify.verify.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.github.benmanes.caffeine.cache.Cache;
import com.sportverify.api.record.RecordApi;
import com.sportverify.api.record.RecordStatus;
import com.sportverify.api.record.SportType;
import com.sportverify.api.record.dto.RecordWithPointsDTO;
import com.sportverify.api.record.dto.SportRecordDTO;
import com.sportverify.api.record.dto.StatusCallbackDTO;
import com.sportverify.api.record.dto.TrackPointDTO;
import com.sportverify.api.verify.AppealStatus;
import com.sportverify.api.verify.BusinessReason;
import com.sportverify.api.verify.RecordQueryStatus;
import com.sportverify.api.verify.Verdict;
import com.sportverify.api.verify.dto.AppealCreateDTO;
import com.sportverify.api.verify.dto.AppealCaseDTO;
import com.sportverify.api.verify.dto.AppealDTO;
import com.sportverify.api.verify.dto.AppealReviewDTO;
import com.sportverify.api.verify.dto.VerificationResultDTO;
import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.Result;
import com.sportverify.common.result.ResultCode;
import com.sportverify.verify.algorithm.EvidenceJsonBuilder;
import com.sportverify.verify.algorithm.BusinessReasonClassifier;
import com.sportverify.verify.algorithm.VerifyEngine;
import com.sportverify.verify.algorithm.model.RuleHit;
import com.sportverify.verify.algorithm.model.VerdictResult;
import com.sportverify.verify.config.RulesSnapshotCodec;
import com.sportverify.verify.entity.Appeal;
import com.sportverify.verify.entity.VerificationResult;
import com.sportverify.verify.mapper.AppealMapper;
import com.sportverify.verify.mapper.VerificationResultMapper;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.BeanUtils;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;

import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * 校验服务（规范「校验状态机」「判定聚合」「终判改判/维持拒绝」）。
 *
 * <p>职责：</p>
 * <ul>
 *   <li>判定主流程：预处理 + R1-R4 → 证据与事件待发行行同事务落库 → Feign 回调 record 迁移状态；</li>
 *   <li>灰度路由：规则集按 userId%100 采样——命中灰度走 rule_version 库内快照，未命中走基线；</li>
 *   <li>幂等：已判定的记录重复触发时只补偿回调。并发计算仅提交一个结果与事件；</li>
 *   <li>申诉：建申诉单（record_id 唯一）/ 管理员终判（乐观锁 + 回调 + 事件待发行行）。</li>
 * </ul>
 *
 * <p>事件出口唯一（TASK-131 接线）：判定/终判事件不在本类直发，而是经
 * {@link VerifyOutboxService} 与结果行同事务写 verify_event_outbox（PENDING），
 * 由 {@code VerifyOutboxRelay} 定时唯一投递（规范「判定事件可靠投递」）。
 * 代价是事件到达延迟由 relay 周期（默认 5s）决定，榜单侧定时结算纠偏兜最终一致。</p>
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class VerifyService {

    /** 已提交的初判结果本地缓存前缀。 */
    private static final String RESULT_CACHE_PREFIX = "verify:result:";

    private final VerifyEngine verifyEngine;
    private final VerificationResultMapper verificationResultMapper;
    private final AppealMapper appealMapper;
    private final RecordApi recordApi;
    private final VerifyOutboxService verifyOutboxService;
    private final RuleVersionService ruleVersionService;
    private final Cache<String, Object> caffeineCache;
    private final ObjectMapper objectMapper;

    /**
     * 对记录执行校验判定（幂等可重放，规范「校验幂等」）：
     * <ol>
     *   <li>结果已终判且 record 状态已同步 → 返回缓存结果（不重算）；</li>
     *   <li>结果已终判但 record 仍 VERIFYING（历史回调失败）→ 仅补偿回调；</li>
     *   <li>未终判 → 初始化占位 → 拉轨迹 → 引擎判定 → 同事务落「证据 + 事件待发行行」
     *       → 回调迁移（事件由 relay 唯一投递）。</li>
     * </ol>
     *
     * <p>无本地长事务（ADR-0009）：路径含 Feign 拉轨迹、MQ 发事件、回调 record 状态，
     * 禁止把远程调用/消息发送包进本地事务，也不因此引入分布式事务框架。幂等占位 + 补偿回调保证最终一致。
     * 判定结果与事件待发行行的两次 DB 写在 {@link VerifyOutboxService} 的同一事务内
     * （只包本地写、不含远程调用），事件投递在事务外由 relay 完成。</p>
     *
     * <p>多个执行者可以并行计算。首个从 VERIFYING 迁移成功的执行者提交证据和事件，
     * 其余执行者重读数据库，并使用已提交的结果补偿 record 状态。</p>
     */
    public VerdictResult verify(Long recordId) {
        VerdictResult cached = readCachedResult(recordId);
        if (cached != null && cached.isFinal()) {
            reconcileCallback(recordId, cached); // 补偿回调，保证 record 状态最终一致
            return cached;
        }

        // 校验中占位（INSERT IGNORE，幂等）：对应状态机副作用「写 verification_result(VERIFYING)」
        verificationResultMapper.initVerifying(recordId);

        // 拉取记录与轨迹（聚合契约单次往返；record-service 内部单次查 sport_record 解析
        // user_id 再单分片路由查 track_point，消除原 getRecord/listPoints 两次 Feign 与重复查询）
        RecordWithPointsDTO recordWithPoints =
                recordApi.getRecordWithPoints(recordId).getData();
        if (recordWithPoints == null || recordWithPoints.getRecord() == null) {
            throw new BizException(ResultCode.RECORD_NOT_FOUND);
        }
        SportRecordDTO record = recordWithPoints.getRecord();
        List<TrackPointDTO> points = recordWithPoints.getPoints();

        // 引擎判定：规则集经灰度路由——floorMod(userId,100)<gray_ratio 用 rule_version 库内
        // 灰度快照（不受 Nacos 瞬时变更影响），未命中走基线（ACTIVE 快照/Nacos 实时配置）；
        // 阈值维度与灰度正交：命中版本后按记录的 sportType 取对应 R1-R4 阈值（缺省回退 RUNNING）
        SportType sportType = SportType.fromCode(record.getSportType());
        RuleVersionService.Selection selection = ruleVersionService.selectRulesForUser(record.getUserId());
        String snapshot = RulesSnapshotCodec.toJson(selection.properties());
        VerdictResult result = verifyEngine.verify(points == null ? List.of() : points,
                RulesSnapshotCodec.fromJson(snapshot),
                sportType == null ? SportType.RUNNING : sportType);
        result.setRecordId(recordId);
        result.setRuleVersion(selection.version());
        result.setRuleSnapshot(snapshot);

        if (!verifyOutboxService.persistResultAndEvent(toEntity(result), record.getUserId())) {
            VerdictResult committed = readPersistedResult(recordId);
            if (committed == null) {
                throw new BizException(ResultCode.SYSTEM_ERROR, "判定冲突后未读到已提交结果");
            }
            reconcileCallback(recordId, committed);
            return committed;
        }

        applyInitialVerdict(recordId, record, result);

        // 缓存判定结果（Caffeine 1min TTL）
        caffeineCache.put(RESULT_CACHE_PREFIX + recordId, result);
        return result;
    }

    /**
     * 结果已终判但 record 状态未同步时补偿回调（幂等：record 已终态则直接返回）。
     *
     * <p>两个收敛场景（压测变更「熔断降级转人工」引入后者）：</p>
     * <ul>
     *   <li>record 仍 VERIFYING：历史回调失败/竞态 → 按 VERIFYING → 终态补迁；</li>
     *   <li>record 已 MANUAL_REVIEW（转人工）：判定实际已完成（慢调用被熔断超时
     *       误判为失败后，verify 侧仍完成了判定）→ 以 verify_db 终判为权威，
     *       迁移 MANUAL_REVIEW → PASSED/REJECTED，转人工记录自动收敛，无需人工介入。</li>
     * </ul>
     */
    private void reconcileCallback(Long recordId, VerdictResult result) {
        SportRecordDTO record = recordApi.getRecord(recordId).getData();
        applyInitialVerdict(recordId, record, result);
    }

    private void applyInitialVerdict(Long recordId, SportRecordDTO record, VerdictResult result) {
        if (record == null || record.getStatus() == null) {
            return;
        }
        int status = record.getStatus();
        if (status != RecordStatus.VERIFYING.getCode() && status != RecordStatus.MANUAL_REVIEW.getCode()) {
            return;
        }
        callbackStatus(recordId, status,
                verdictToRecordStatus(result.getVerdict()), record.getVersion(), result);
    }

    /** 状态回调：非 0 响应视为失败抛出（交由消费端重试/死信） */
    private void callbackStatus(Long recordId, Integer fromStatus, Integer toStatus, Integer version,
                                VerdictResult verified) {
        StatusCallbackDTO callback = new StatusCallbackDTO(recordId, fromStatus, toStatus, version);
        if (verified != null) {
            callback.setVerifiedDistanceKm(verified.getVerifiedDistanceKm());
            callback.setVerifiedDurationSeconds(verified.getVerifiedDurationSeconds());
            callback.setValidCoverageRatio(verified.getValidCoverageRatio());
        }
        Result<Void> resp = recordApi.statusCallback(recordId, callback);
        if (resp == null || resp.getCode() != 0) {
            throw new BizException(ResultCode.RECORD_STATUS_INVALID,
                    "状态回调失败：" + (resp == null ? "无响应" : resp.getMessage()));
        }
        log.info("状态回调成功：recordId={}, {} → {}", recordId, fromStatus, toStatus);
    }

    /**
     * 查询校验结果（record 查询判定时经 verify-api 拉取；未终判返回 VERIFYING 占位）。
     */
    public VerificationResultDTO getVerificationResult(Long recordId) {
        VerificationResult row = verificationResultMapper.selectById(recordId);
        VerificationResultDTO dto = new VerificationResultDTO();
        if (row == null) {
            dto.setRecordId(recordId);
            dto.setVerdict(Verdict.VERIFYING.getCode());
            return dto;
        }
        BeanUtils.copyProperties(row, dto);
        if (dto.getInitialVerdict() == null) {
            dto.setInitialVerdict(extractInitialVerdict(row.getRuleHits(), row.getVerdict()));
        }
        dto.setDecisionReasons(DecisionReasonTranslator.translate(row.getRuleHits(), objectMapper));
        BusinessReason reason = BusinessReason.fromCode(row.getBusinessReasonCode());
        if (reason == null) {
            reason = resolveLegacyBusinessReason(row);
        }
        if (reason != null) {
            dto.setBusinessReasonCode(reason.name());
            dto.setBusinessReasonLabel(reason.label());
        }
        return dto;
    }

    /** 按记录查询持久化的申诉单；无申诉返回 null（供记录所有者视图与幂等建单使用）。 */
    public AppealDTO getAppealByRecordId(Long recordId) {
        Appeal appeal = appealMapper.selectOne(new LambdaQueryWrapper<Appeal>()
                .eq(Appeal::getRecordId, recordId));
        return appeal == null ? null : toDto(appeal);
    }

    /**
     * 管理员申诉案件详情：在同一份响应里返回申诉、含原始 ruleHits 的初判视图与记录摘要。
     * 仅由网关 ADMIN 治理面调用；终判仍走原 review 接口。
     */
    public AppealCaseDTO getAppealCase(Long appealId) {
        Appeal appeal = requireAppeal(appealId);
        AppealCaseDTO dto = new AppealCaseDTO();
        dto.setAppeal(toDto(appeal));
        dto.setVerification(getVerificationResult(appeal.getRecordId()));
        dto.setRecordQueryStatus(RecordQueryStatus.UNAVAILABLE);
        try {
            dto.setRecord(requireRecord(appeal.getRecordId()));
            dto.setRecordQueryStatus(RecordQueryStatus.AVAILABLE);
        } catch (RuntimeException e) {
            // 记录摘要读失败不遮蔽已持久化的初判证据与用户申诉理由；终判时仍会强制校验记录状态。
            log.warn("管理员案件详情读取记录摘要失败：appealId={}, recordId={}",
                    appealId, appeal.getRecordId(), e);
        }
        return dto;
    }

    /**
     * 创建申诉单（规范「申诉提交」：建 appeal 单 record_id 唯一）。
     * 唯一键冲突 → 幂等返回既有申诉单。
     */
    public AppealDTO createAppeal(AppealCreateDTO dto) {
        Appeal appeal = new Appeal();
        appeal.setRecordId(dto.getRecordId());
        appeal.setUserId(dto.getUserId());
        appeal.setReason(dto.getReason());
        appeal.setStatus(AppealStatus.PENDING.getCode());
        appeal.setCreatedAt(LocalDateTime.now());
        try {
            appealMapper.insert(appeal);
        } catch (DuplicateKeyException e) {
            Appeal existing = appealMapper.selectOne(new LambdaQueryWrapper<Appeal>()
                    .eq(Appeal::getRecordId, dto.getRecordId()));
            if (existing == null) {
                throw new BizException(ResultCode.SYSTEM_ERROR, "申诉单唯一键冲突但查询失败");
            }
            log.info("申诉单已存在，幂等返回：recordId={}", dto.getRecordId());
            return toDto(existing);
        }
        return toDto(appeal);
    }

    /**
     * 待审申诉单查询上限（TASK-261 R3，G10 无界收口）.
     * 值域沿 VerifyController EXHAUSTED_LIMIT_MAX=200 先例（=200）。
     */
    private static final int PENDING_APPEALS_LIMIT_MAX = 200;

    /**
     * 待审核申诉队列（B15）：按 id DESC 返回<b>最新至多
     * {@value #PENDING_APPEALS_LIMIT_MAX} 条</b> PENDING 状态申诉单
     * （TASK-261 R3 语义收窄：原语义为无界全量查询，积压异常态会整表倾倒；
     * 正常待审规模远小于上限，超限积压本身属异常态），供管理后台
     * List&lt;AppealDTO&gt; 展示并驱动终判，终结盲打 ID。
     */
    public List<AppealDTO> listPendingAppeals() {
        List<Appeal> list = appealMapper.selectList(new LambdaQueryWrapper<Appeal>()
                .eq(Appeal::getStatus, AppealStatus.PENDING.getCode())
                .orderByDesc(Appeal::getId)
                // LIMIT 硬编码常量拼接（无外部入参，无注入面）；截断保最新（id DESC）
                .last("LIMIT " + PENDING_APPEALS_LIMIT_MAX));
        return list.stream().map(this::toDto).toList();
    }

    /** 仅已进入申诉的记录可终判，同一结论重试时补齐 record 状态。 */
    public AppealDTO reviewAppeal(Long appealId, AppealReviewDTO dto) {
        boolean pass = Boolean.TRUE.equals(dto.getPass());
        int targetStatus = pass ? AppealStatus.RE_PASSED.getCode() : AppealStatus.RE_CONFIRMED.getCode();
        int recordTarget = pass ? RecordStatus.RE_PASSED.getCode() : RecordStatus.RE_CONFIRMED.getCode();
        int pending = AppealStatus.PENDING.getCode();
        Appeal appeal = requireAppeal(appealId);
        if (Objects.equals(appeal.getStatus(), pending)) {
            SportRecordDTO record = requireRecord(appeal.getRecordId());
            boolean ready = Objects.equals(record.getStatus(), RecordStatus.APPEALING.getCode());
            if (ready) {
                int rows = verifyOutboxService.updateAppealAndEvent(appealId, pending,
                        targetStatus, dto.getOperator(), dto.getRecheckResult(),
                        pass ? Verdict.PASSED : Verdict.REJECTED, appeal.getRecordId(), appeal.getUserId());
                if (rows == 1) {
                    appeal.setStatus(targetStatus);
                    appeal.setOperator(dto.getOperator());
                    appeal.setRecheckResult(dto.getRecheckResult());
                    appeal.setReviewedAt(LocalDateTime.now());
                    applyAppealVerdict(appeal, record, recordTarget);
                    return toDto(appeal);
                }
            }
            appeal = requireAppeal(appealId);
            if (Objects.equals(appeal.getStatus(), pending)) {
                if (ready) {
                    throw new BizException(ResultCode.APPEAL_STATUS_INVALID, "并发冲突：申诉单状态已变更");
                }
                throw new BizException(ResultCode.RECORD_STATUS_INVALID, "记录不在 APPEALING 状态");
            }
        }
        if (!Objects.equals(appeal.getStatus(), targetStatus)) {
            throw new BizException(ResultCode.APPEAL_STATUS_INVALID, "申诉单已有不同的终判结论");
        }
        applyAppealVerdict(appeal, requireRecord(appeal.getRecordId()), recordTarget);
        return toDto(appeal);
    }

    private Appeal requireAppeal(Long appealId) {
        Appeal appeal = appealMapper.selectById(appealId);
        if (appeal == null) {
            throw new BizException(ResultCode.APPEAL_NOT_FOUND);
        }
        return appeal;
    }

    private SportRecordDTO requireRecord(Long recordId) {
        Result<SportRecordDTO> response = recordApi.getRecord(recordId);
        if (response == null || response.getCode() != 0 || response.getData() == null) {
            throw new BizException(ResultCode.RECORD_NOT_FOUND);
        }
        return response.getData();
    }

    private void applyAppealVerdict(Appeal appeal, SportRecordDTO record, int recordTarget) {
        caffeineCache.invalidate(RESULT_CACHE_PREFIX + appeal.getRecordId());
        if (Objects.equals(record.getStatus(), recordTarget)) {
            return;
        }
        if (!Objects.equals(record.getStatus(), RecordStatus.APPEALING.getCode())) {
            throw new BizException(ResultCode.RECORD_STATUS_INVALID, "记录不在 APPEALING 状态");
        }
        callbackStatus(appeal.getRecordId(), RecordStatus.APPEALING.getCode(), recordTarget,
                record.getVersion(), null);
    }

    // ===== 私有工具 =====

    /** 读取判定结果：本地缓存优先，其次 DB（重复消费/重放不重算） */
    private VerdictResult readCachedResult(Long recordId) {
        Object cached = caffeineCache.getIfPresent(RESULT_CACHE_PREFIX + recordId);
        if (cached instanceof VerdictResult vr && vr.isFinal()) {
            return vr;
        }
        return readPersistedResult(recordId);
    }

    private VerdictResult readPersistedResult(Long recordId) {
        VerificationResult row = verificationResultMapper.selectById(recordId);
        if (row == null || row.getVerdict() == null || row.getVerdict() == Verdict.VERIFYING.getCode()) {
            return null;
        }
        return VerdictResult.builder()
                .recordId(recordId)
                .verdict(Verdict.fromCode(row.getVerdict()))
                .score(row.getScore() == null ? 0 : row.getScore())
                .businessReason(BusinessReason.fromCode(row.getBusinessReasonCode()))
                .verifiedDistanceKm(row.getVerifiedDistanceKm())
                .verifiedDurationSeconds(row.getVerifiedDurationSeconds())
                .validCoverageRatio(row.getValidCoverageRatio())
                .build();
    }

    /** 判定结果 → verification_result 实体（rule_hits 为证据 JSON） */
    private VerificationResult toEntity(VerdictResult result) {
        VerificationResult entity = new VerificationResult();
        entity.setRecordId(result.getRecordId());
        entity.setVerdict(result.getVerdict().getCode());
        entity.setScore(result.getScore());
        entity.setVerifiedDistanceKm(result.getVerifiedDistanceKm());
        entity.setVerifiedDurationSeconds(result.getVerifiedDurationSeconds());
        entity.setValidCoverageRatio(result.getValidCoverageRatio());
        entity.setBusinessReasonCode(result.getBusinessReason() == null
                ? null : result.getBusinessReason().name());
        try {
            entity.setRuleHits(EvidenceJsonBuilder.build(result, objectMapper));
        } catch (Exception e) {
            throw new IllegalStateException("无法保存判定证据，recordId=" + result.getRecordId(), e);
        }
        entity.setCheckedAt(LocalDateTime.now());
        return entity;
    }

    /** 历史判定没有独立业务原因列时，从已保存的证据 JSON 兜底归类。 */
    private BusinessReason resolveLegacyBusinessReason(VerificationResult row) {
        if (row.getRuleHits() == null || row.getRuleHits().isBlank()) {
            return null;
        }
        try {
            com.fasterxml.jackson.databind.JsonNode evidence = objectMapper.readTree(row.getRuleHits());
            List<RuleHit> hits = new ArrayList<>();
            for (com.fasterxml.jackson.databind.JsonNode node : evidence.path("hits")) {
                String rule = node.path("rule").asText(null);
                if (rule == null) {
                    continue;
                }
                RuleHit hit = new RuleHit();
                hit.setRule(rule);
                String level = node.path("level").asText(null);
                if (level != null) {
                    hit.setLevel(com.sportverify.verify.algorithm.RuleLevel.valueOf(level));
                }
                hit.setDetail(node.path("detail").asText(null));
                hits.add(hit);
            }
            Map<String, String> outcomes = new LinkedHashMap<>();
            com.fasterxml.jackson.databind.JsonNode outcomeNode = evidence.path("ruleOutcomes");
            if (outcomeNode.isObject()) {
                outcomeNode.fields().forEachRemaining(entry -> outcomes.put(entry.getKey(), entry.getValue().asText()));
            }
            return BusinessReasonClassifier.classify(hits, outcomes);
        } catch (Exception e) {
            log.warn("历史校验证据无法归类业务原因：recordId={}", row.getRecordId(), e);
            return null;
        }
    }

    /** verdict → record 终态（PASSED/REJECTED ↔ PASSED/REJECTED；终判复用同映射） */
    private Integer verdictToRecordStatus(Verdict verdict) {
        return verdict == Verdict.PASSED ? RecordStatus.PASSED.getCode() : RecordStatus.REJECTED.getCode();
    }

    private AppealDTO toDto(Appeal appeal) {
        AppealDTO dto = new AppealDTO();
        BeanUtils.copyProperties(appeal, dto);
        return dto;
    }

    /**
     * 历史数据可能没有独立的 initial_verdict：优先读证据 JSON 中保留的初判 verdict，
     * 再回退到当前 verdict。这样改判通过后的初判原因仍然完整。
     */
    private Integer extractInitialVerdict(String ruleHits, Integer fallback) {
        if (ruleHits != null && !ruleHits.isBlank()) {
            try {
                String raw = objectMapper.readTree(ruleHits).path("verdict").asText("");
                if ("PASSED".equalsIgnoreCase(raw)) {
                    return Verdict.PASSED.getCode();
                }
                if ("REJECTED".equalsIgnoreCase(raw)) {
                    return Verdict.REJECTED.getCode();
                }
            } catch (Exception ignored) {
                // 损坏/旧版证据不阻断判定查询，按当前结论回退。
            }
        }
        return fallback;
    }
}
