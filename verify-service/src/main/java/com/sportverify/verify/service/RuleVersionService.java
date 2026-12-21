package com.sportverify.verify.service;

import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.ResultCode;
import com.sportverify.verify.config.RulesSnapshotCodec;
import com.sportverify.verify.config.VerifyProperties;
import com.sportverify.verify.dto.RuleVersionCreateRequest;
import com.sportverify.verify.entity.RuleVersion;
import com.sportverify.verify.entity.RuleVersionStatus;
import com.sportverify.verify.mapper.RuleVersionMapper;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.redisson.api.RTopic;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.Map;
import java.util.function.Supplier;

/**
 * 规则灰度路由服务（规范「灰度采样路由」「规则快照隔离」，审批版 §7.4）。
 *
 * <p>路由规则：{@code floorMod(userId,100) < gray_ratio} 走灰度版本库内快照，
 * 否则走基线（ACTIVE 版本快照，尚无版本时回退 Nacos 实时配置）。
 * 同一 userId 的采样键恒定，分支不随请求时序/实例抖动。</p>
 *
 * <p>读路径经 {@link RuleCacheService} 二级缓存（Caffeine → Redis → DB 回填两级，
 * 含空值/互斥/抖动的三防护）取灰度路由行与版本快照，命中即不查库。版本生命周期操作
 * （调比例/全量）负责失效路由 key——本实例立即生效，其余实例经 Redis 广播即时失效
 * （广播不可用时退化为 TTL 收敛）。判定结果缓存不在此范围（维持单层 Caffeine，见 CacheConfig）。</p>
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class RuleVersionService {

    /**
     * 规则缓存失效广播 topic（Redis pub/sub，跨实例扇出）。
     * 灰度比例/版本状态缓存在各实例本地，管理操作须通知全部实例失效，见
     * {@code RuleCacheInvalidationListener}。
     */
    public static final String RULE_CACHE_TOPIC = "verify:rules:invalidate";

    /** 灰度路由缓存 key（公开：失效广播订阅者复用同一失效对象） */
    public static final String KEY_GRAY_ROUTE = "verify:rules:gray";

    /** 基线路由缓存 key（同上） */
    public static final String KEY_ACTIVE_ROUTE = "verify:rules:active";

    /** 版本快照缓存 key 前缀：key 含版本号（rules:v{version}），版本间快照互不混淆 */
    private static final String KEY_SNAPSHOT_PREFIX = "verify:rules:v";

    private final RuleVersionMapper ruleVersionMapper;
    private final VerifyProperties verifyProperties;
    private final RedissonClient redissonClient;
    private final RuleCacheService ruleCacheService;

    /**
     * 取 userId 当前应用的规则集（校验入口每次判定调用）：
     * <ol>
     *   <li>存在采样中的灰度版本且 floorMod(userId,100) &lt; gray_ratio → 库内灰度快照；</li>
     *   <li>否则基线：ACTIVE 版本快照；尚无版本 → Nacos 实时配置。</li>
     * </ol>
     *
     * <p>userId 为空（历史数据无归属）时防御性走基线，不让灰度路由阻断判定。</p>
     */
    public VerifyProperties getActiveRulesForUser(Long userId) {
        return selectRulesForUser(userId).properties();
    }

    public record Selection(String version, VerifyProperties properties) { }

    public Selection selectRulesForUser(Long userId) {
        if (userId != null) {
            RuleVersion gray = cachedRoute(KEY_GRAY_ROUTE, ruleVersionMapper::selectSamplingGray);
            if (gray != null && gray.getGrayRatio() != null
                    && Math.floorMod(userId, 100) < gray.getGrayRatio()) {
                return selectedSnapshot(gray);
            }
        }
        RuleVersion active = cachedRoute(KEY_ACTIVE_ROUTE, ruleVersionMapper::selectActive);
        return active == null ? new Selection("live-config", verifyProperties) : selectedSnapshot(active);
    }

    private Selection selectedSnapshot(RuleVersion version) {
        VerifyProperties props = snapshotRules(version);
        return props == verifyProperties ? new Selection("live-config:fallback", props)
                : new Selection(version.getVersion(), props);
    }

    // ===== 版本生命周期（管理端：创建 → 调灰度/回滚 → 全量发布） =====

    /**
     * 创建规则版本（规范「创建灰度版本」）：快照 rules_json 落库 + 状态 GRAY + 初始灰度比例。
     *
     * <p>快照来源优先级：请求携带 rules（管理员直接下发新阈值）&gt; 当前基线
     * （ACTIVE 快照 / Nacos 实时值）。携带正灰度比例时校验「至多一个采样中版本」，
     * 避免两个灰度版本争抢同一段 userId%100 采样桶；版本号唯一键兜底重复创建。</p>
     */
    public RuleVersion createVersion(RuleVersionCreateRequest request) {
        // TASK-254 E11 前半（R2）：请求携带规则快照时先程序化校验（零约束零级联的历史缺陷——
        // windowPoints=1 除零 / windowPoints=0 数组越界 / 越界比值等坏快照不得进灰度采样判定链路）；
        // rules=null（快照当前基线）行为不变。校验不引注解级联（VerifyProperties/Request/Controller 零改动）。
        if (request.getRules() != null) {
            validateSnapshotRules(request.getRules());
        }
        int grayRatio = request.getGrayRatio() == null ? 0 : request.getGrayRatio();
        if (grayRatio < 0 || grayRatio > 100) {
            throw new BizException(ResultCode.RULE_VERSION_CONFLICT, "灰度比例须在 0-100");
        }
        if (grayRatio > 0 && ruleVersionMapper.countOtherSampling(null) > 0) {
            throw new BizException(ResultCode.RULE_VERSION_CONFLICT,
                    "已有灰度版本在采样，请先回滚（gray_ratio=0）或全量发布");
        }
        VerifyProperties snapshot = request.getRules() != null ? request.getRules() : baselineRules();
        RuleVersion version = new RuleVersion();
        version.setVersion(resolveVersionNo(request.getVersion()));
        version.setRulesJson(RulesSnapshotCodec.toJson(snapshot));
        version.setGrayRatio(grayRatio);
        version.setStatus(RuleVersionStatus.GRAY.getCode());
        version.setCreatedAt(LocalDateTime.now());
        try {
            ruleVersionMapper.insert(version);
        } catch (DuplicateKeyException e) {
            throw new BizException(ResultCode.RULE_VERSION_CONFLICT, "版本号已存在：" + version.getVersion());
        }
        invalidateRouteCache(version.getId());
        return version;
    }

    /**
     * 调整灰度比例（规范「秒级回滚」）：gray_ratio=0 即回滚——本实例立即失效路由缓存，
     * 其余实例 ≤60s TTL 收敛，新版本不再被采样，基线不受影响。
     *
     * <p>仅 GRAY 可调，且 UPDATE 带 status=0 乐观条件：与并发全量发布冲突影响 0 行即报错，
     * 避免「比例已改但版本已全量」的脏状态。</p>
     */
    public RuleVersion updateGrayRatio(Long id, Integer grayRatio) {
        if (grayRatio == null || grayRatio < 0 || grayRatio > 100) {
            throw new BizException(ResultCode.RULE_VERSION_CONFLICT, "灰度比例须在 0-100");
        }
        RuleVersion version = mustGet(id);
        if (version.getStatus() != RuleVersionStatus.GRAY.getCode()) {
            throw new BizException(ResultCode.RULE_VERSION_STATUS_INVALID, "仅 GRAY 版本可调灰度比例");
        }
        if (grayRatio > 0 && ruleVersionMapper.countOtherSampling(id) > 0) {
            throw new BizException(ResultCode.RULE_VERSION_CONFLICT,
                    "已有灰度版本在采样，请先回滚（gray_ratio=0）或全量发布");
        }
        if (ruleVersionMapper.updateGrayRatio(id, grayRatio) == 0) {
            throw new BizException(ResultCode.RULE_VERSION_STATUS_INVALID, "并发冲突：版本状态已变更");
        }
        invalidateRouteCache(version.getId());
        return mustGet(id);
    }

    /**
     * 全量发布（规范「全量发布」「版本状态约束」）：gray_ratio=100 + 状态 ACTIVE，
     * 旧 ACTIVE 与遗留 GRAY 一并置 RETIRED——此后全部用户路由到本版本快照（新基线）。
     *
     * <p>并发保证「同一时刻至多一个 ACTIVE」：事务内先 FOR UPDATE 锁全部未退役行
     * 串行化（后到者能看到先到者晋升的新 ACTIVE 并将其退役），晋升再带 status=0
     * 乐观条件双保险。重复发布幂等返回。</p>
     */
    @Transactional(rollbackFor = Exception.class)
    public RuleVersion activate(Long id) {
        ruleVersionMapper.lockNonRetiredForUpdate(); // 串行化并发状态迁移（必须事务内）
        RuleVersion version = mustGet(id);
        if (version.getStatus() == RuleVersionStatus.ACTIVE.getCode()) {
            return version; // 幂等：已全量
        }
        if (version.getStatus() != RuleVersionStatus.GRAY.getCode()) {
            throw new BizException(ResultCode.RULE_VERSION_STATUS_INVALID, "仅 GRAY 版本可全量发布");
        }
        ruleVersionMapper.retireOthers(id);
        if (ruleVersionMapper.promoteToActive(id) == 0) {
            throw new BizException(ResultCode.RULE_VERSION_STATUS_INVALID, "并发冲突：版本状态已变更");
        }
        invalidateRouteCache(version.getId());
        return mustGet(id);
    }

    // ===== 私有工具 =====

    /**
     * 规则快照程序化校验（TASK-254 E11 前半，spec §3 R2）：违规抛 BizException（参数错误类，
     * message 含字段路径与实际值）。校验范围：vDrift &gt; 0；legacy 扁平 r1-r4 与 bySportType
     * 每条目同一套 R1-R4 约束；通用 R5 约束。阈值对象有默认值（非 null），bySportType 条目值
     * 为 null 视为违规（防 NPE 进判定链路）。
     */
    private void validateSnapshotRules(VerifyProperties props) {
        VerifyProperties.Rules rules = props.getRules();
        require(rules.getVDrift() > 0, "rules.vDrift", rules.getVDrift(), "> 0");
        validateR1(rules.getR1(), "rules.r1");
        validateR2(rules.getR2(), "rules.r2");
        validateR3(rules.getR3(), "rules.r3");
        validateR4(rules.getR4(), "rules.r4");
        for (Map.Entry<String, VerifyProperties.Rules.RuleThreshold> entry
                : rules.getBySportType().entrySet()) {
            String path = "rules.bySportType." + entry.getKey();
            if (entry.getValue() == null) {
                throw new BizException(ResultCode.RULE_VERSION_CONFLICT,
                        "规则参数非法：" + path + "=null，须为非空阈值集");
            }
            validateThreshold(entry.getValue(), path);
        }
        VerifyProperties.R5 r5 = rules.getR5();
        require(r5.getOffRoadRatio() > 0 && r5.getOffRoadRatio() < 1,
                "rules.r5.offRoadRatio", r5.getOffRoadRatio(), "∈ (0,1)");
        require(r5.getHardOffRoadRatio() > 0 && r5.getHardOffRoadRatio() <= 1
                        && r5.getHardOffRoadRatio() >= r5.getOffRoadRatio(),
                "rules.r5.hardOffRoadRatio", r5.getHardOffRoadRatio(),
                "∈ (0,1] 且 >= offRoadRatio(" + r5.getOffRoadRatio() + ")");
        require(r5.getMinPoints() >= 1, "rules.r5.minPoints", r5.getMinPoints(), ">= 1");
    }

    /** 单类型阈值集 R1-R4 约束（legacy 与 bySportType 条目共用同一套） */
    private void validateThreshold(VerifyProperties.Rules.RuleThreshold t, String path) {
        validateR1(t.getR1(), path + ".r1");
        validateR2(t.getR2(), path + ".r2");
        validateR3(t.getR3(), path + ".r3");
        validateR4(t.getR4(), path + ".r4");
    }

    private void validateR1(VerifyProperties.R1 r1, String path) {
        require(r1.getSpeed() > 0, path + ".speed", r1.getSpeed(), "> 0");
        require(r1.getWindowPoints() >= 2, path + ".windowPoints", r1.getWindowPoints(), ">= 2");
        require(r1.getMinWindows() >= 1, path + ".minWindows", r1.getMinWindows(), ">= 1");
    }

    private void validateR2(VerifyProperties.R2 r2, String path) {
        require(r2.getAccel() > 0, path + ".accel", r2.getAccel(), "> 0");
        require(r2.getMinCount() >= 1, path + ".minCount", r2.getMinCount(), ">= 1");
    }

    private void validateR3(VerifyProperties.R3 r3, String path) {
        require(r3.getMinMinutes() >= 1, path + ".minMinutes", r3.getMinMinutes(), ">= 1");
        require(r3.getMaxMeters() > 0, path + ".maxMeters", r3.getMaxMeters(), "> 0");
        require(r3.getSegmentRatio() > 0 && r3.getSegmentRatio() <= 1,
                path + ".segmentRatio", r3.getSegmentRatio(), "∈ (0,1]");
    }

    private void validateR4(VerifyProperties.R4 r4, String path) {
        require(r4.getMaxRatio() >= 1, path + ".maxRatio", r4.getMaxRatio(), ">= 1");
        require(r4.getMinCumulativeMeters() >= 0, path + ".minCumulativeMeters",
                r4.getMinCumulativeMeters(), ">= 0");
    }

    /** 统一违规抛出（参数错误类，message 含字段路径与实际值） */
    private void require(boolean ok, String fieldPath, Object actual, String expectation) {
        if (!ok) {
            throw new BizException(ResultCode.RULE_VERSION_CONFLICT,
                    "规则参数非法：" + fieldPath + "=" + actual + "，须满足 " + expectation);
        }
    }

    /**
     * 基线规则集：全量 ACTIVE 版本快照（「新版本变为基线」，全量后仍执行已验证的规则，
     * 不受 Nacos 瞬时变更影响）；尚无版本时回退 Nacos 实时配置（阈值可配的原路径）。
     */
    private VerifyProperties baselineRules() {
        RuleVersion active = cachedRoute(KEY_ACTIVE_ROUTE, ruleVersionMapper::selectActive);
        return active == null ? verifyProperties : snapshotRules(active);
    }

    /**
     * 版本快照 → 规则执行对象。经二级缓存读：缓存 key 含 version，快照落库后不可变，
     * 命中即不查库、不重复反序列化。快照损坏不阻断校验主流程：记错误日志
     * （可观测告警点）并降级 Nacos 实时配置。
     */
    private VerifyProperties snapshotRules(RuleVersion version) {
        String key = KEY_SNAPSHOT_PREFIX + version.getVersion();
        try {
            // 快照源是已查库的 version 行（rule_version.rules_json）：二级未命中才反序列化
            return ruleCacheService.get(key, VerifyProperties.class,
                            () -> RulesSnapshotCodec.fromJson(version.getRulesJson()))
                    .orElse(verifyProperties);
        } catch (Exception e) {
            log.error("规则快照解析失败，降级 Nacos 实时配置：version={}", version.getVersion(), e);
            return verifyProperties;
        }
    }

    /**
     * 失效灰度/基线路由缓存并广播：本实例立即生效，其余实例经 Redis 广播即时失效，
     * 回滚秒级全网收敛（Redis 不可用时广播降级为 ≤60s TTL 收敛，不产生新故障面）。
     * 快照 key 不失效——快照落库后不可变。
     *
     * <p>广播必须在 DB 提交后发出：否则其他实例先收到广播、重查到旧状态回填缓存，
     * 反而把旧值续命一个 TTL。activate 处于事务内，经 afterCommit 同步器挂到提交后
     * （与 record-service「事务提交后发事件」同一手法）；非事务路径直接发。</p>
     */
    private void invalidateRouteCache(Long versionId) {
        // 精准失效两级缓存（本地 Caffeine + 跨实例 Redis DEL）：变更后下次读取回源最新值。
        // 版本快照 key 不失效——快照落库后不可变。
        ruleCacheService.invalidate(KEY_GRAY_ROUTE);
        ruleCacheService.invalidate(KEY_ACTIVE_ROUTE);
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override
                public void afterCommit() {
                    broadcastInvalidation(versionId);
                }
            });
        } else {
            broadcastInvalidation(versionId);
        }
    }

    /** 发布失效广播（负载为版本 id，便于订阅侧日志定位；失败仅告警不阻断管理操作） */
    private void broadcastInvalidation(Long versionId) {
        try {
            RTopic topic = redissonClient.getTopic(RULE_CACHE_TOPIC, StringCodec.INSTANCE);
            topic.publish(String.valueOf(versionId));
            log.info("规则缓存失效广播已发送：versionId={}", versionId);
        } catch (Exception e) {
            log.warn("规则缓存失效广播发送失败，跨实例退化为 TTL 收敛：versionId={}", versionId, e);
        }
    }

    /** 按 id 取版本，不存在报 4002（管理端显式 404 语义） */
    private RuleVersion mustGet(Long id) {
        RuleVersion version = ruleVersionMapper.selectById(id);
        if (version == null) {
            throw new BizException(ResultCode.RULE_VERSION_NOT_FOUND);
        }
        return version;
    }

    /** 版本号缺省自动生成 vyyyyMMddHHmmss（同秒重复由 uk_version 兜底报冲突） */
    private String resolveVersionNo(String requested) {
        if (requested != null && !requested.isBlank()) {
            return requested.trim();
        }
        return "v" + LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMddHHmmss"));
    }

    /**
     * 路由行缓存读取（灰度/基线各一把 key）：经二级缓存——本地/Redis 命中即返回，
     * 两级 miss 才回源 DB（loader）并在两级回填；DB 无此路由（如回滚后无采样灰度）
     * 返回 null（RuleCacheService 内部以空值哨兵防穿透）。改库后必须失效对应 key，
     * 否则本实例/他实例在 TTL 内仍按旧比例采样。
     */
    private RuleVersion cachedRoute(String key, Supplier<RuleVersion> loader) {
        return ruleCacheService.get(key, RuleVersion.class, loader).orElse(null);
    }
}
