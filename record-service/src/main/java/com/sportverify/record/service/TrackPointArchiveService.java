package com.sportverify.record.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper;
import com.sportverify.api.record.RecordStatus;
import com.sportverify.common.trace.TraceIds;
import com.sportverify.record.entity.SportRecord;
import com.sportverify.record.entity.TrackPoint;
import com.sportverify.record.entity.TrackPointArchive;
import com.sportverify.record.mapper.SportRecordMapper;
import com.sportverify.record.mapper.TrackPointArchiveMapper;
import com.sportverify.record.mapper.TrackPointMapper;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import lombok.extern.slf4j.Slf4j;
import org.redisson.api.RLock;
import org.redisson.api.RedissonClient;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.LocalDateTime;
import java.util.List;
import java.util.Set;

/**
 * 轨迹点冷热分离归档任务（课题 3）。
 *
 * <p>候选边界：终态（PASSED/REJECTED/RE_PASSED/RE_CONFIRMED）且 end_time 早于
 * 冷边界（默认 90 天）且未归档。verify 判定链路前置为 VERIFYING 活跃态，
 * 恒热数据，永不与归档冲突。</p>
 *
 * <p>候选被锁定后重读状态和申诉窗口。复制到归档表、删除热轨迹和设置标志在同一事务。</p>
 */
@Slf4j
@Service
public class TrackPointArchiveService {

    /** 归档任务互斥锁（多实例至多一个执行者） */
    static final String ARCHIVE_LOCK_KEY = "lock:track:archive";

    /** 终态集合：判定/复判闭环，不再被判定链路触碰 */
    private static final Set<Integer> FINAL_STATUSES = Set.of(
            RecordStatus.PASSED.getCode(),
            RecordStatus.REJECTED.getCode(),
            RecordStatus.RE_PASSED.getCode(),
            RecordStatus.RE_CONFIRMED.getCode());

    private final SportRecordMapper sportRecordMapper;
    private final TrackPointMapper trackPointMapper;
    private final TrackPointArchiveMapper trackPointArchiveMapper;
    private final RedissonClient redissonClient;
    private final Counter migratedCounter;
    private final TransactionTemplate transaction;

    @Value("${track.archive.cold-days:90}")
    private long coldDays;

    @Value("${track.archive.batch-records:20}")
    private int batchRecords;

    @Value("${record.appeal.window-days:14}")
    private long appealWindowDays = 14;

    public TrackPointArchiveService(SportRecordMapper sportRecordMapper,
            TrackPointMapper trackPointMapper,
            TrackPointArchiveMapper trackPointArchiveMapper,
            RedissonClient redissonClient, MeterRegistry meterRegistry,
            PlatformTransactionManager transactionManager) {
        this.sportRecordMapper = sportRecordMapper;
        this.trackPointMapper = trackPointMapper;
        this.trackPointArchiveMapper = trackPointArchiveMapper;
        this.redissonClient = redissonClient;
        this.transaction = new TransactionTemplate(transactionManager);
        this.migratedCounter = Counter.builder("track.archive.migrated.records")
                .description("Number of records archived to track_point_archive")
                .register(meterRegistry);
    }

    /**
     * 归档扫描（默认 1h 一轮；fixedDelay 保证上一轮跑完再计时）。
     * 锁服务异常时跳过本轮（可用性优先，归档可延迟）。
     */
    @Scheduled(fixedDelayString = "${track.archive.interval-ms:3600000}")
    public void archiveSweep() {
        TraceIds.put(TraceIds.newId());
        try {
            RLock lock = null;
            try {
                lock = redissonClient.getLock(ARCHIVE_LOCK_KEY);
            } catch (RuntimeException ex) {
                log.warn("track archive lock service error, skip round", ex);
                return;
            }
            if (!tryLockQuietly(lock)) {
                return;
            }
            try {
                sweepOnce();
            } finally {
                unlockQuietly(lock);
            }
        } finally {
            TraceIds.clear();
        }
    }

    /** 单轮扫描：候选取批后逐记录迁移，单记录失败不断轮 */
    void sweepOnce() {
        LocalDateTime now = LocalDateTime.now();
        LocalDateTime cutoff = now.minusDays(coldDays);
        LocalDateTime appealCutoff = now.minusDays(appealWindowDays);
        List<SportRecord> candidates = sportRecordMapper.selectList(
                new LambdaQueryWrapper<SportRecord>()
                        .eq(SportRecord::getArchived, 0)
                        .in(SportRecord::getStatus, FINAL_STATUSES)
                        .isNotNull(SportRecord::getEndTime)
                        .lt(SportRecord::getEndTime, cutoff)
                        .and(query -> query.ne(SportRecord::getStatus, RecordStatus.REJECTED.getCode())
                                .or().le(SportRecord::getInitialVerdictVisibleAt, appealCutoff))
                        .orderByAsc(SportRecord::getId)
                        .last("LIMIT " + batchRecords));
        for (SportRecord record : candidates) {
            try {
                transaction.executeWithoutResult(tx -> {
                    SportRecord current = sportRecordMapper.selectByIdForUpdate(record.getId());
                    if (canArchive(current, cutoff, appealCutoff)) {
                        archiveOne(current);
                    }
                });
            } catch (RuntimeException ex) {
                log.warn("archive record failed, continue next: recordId={}",
                        record.getId(), ex);
            }
        }
    }

    private boolean canArchive(SportRecord record, LocalDateTime cutoff, LocalDateTime appealCutoff) {
        if (record == null || !Integer.valueOf(0).equals(record.getArchived()) || record.getStatus() == null
                || !FINAL_STATUSES.contains(record.getStatus()) || record.getEndTime() == null
                || !record.getEndTime().isBefore(cutoff)) {
            return false;
        }
        return record.getStatus() != RecordStatus.REJECTED.getCode()
                || (record.getInitialVerdictVisibleAt() != null
                && !record.getInitialVerdictVisibleAt().isAfter(appealCutoff));
    }

    /**
     * 锁住记录后，在同一事务置标志、迁移并删除热数据。
     * 限定旧状态并在数据库时间上确认申诉期限，避免节点时钟偏差造成提前归档。
     */
    void archiveOne(SportRecord record) {
        Long recordId = record.getId();
        Long userId = record.getUserId();
        if (!markArchived(record)) {
            return;
        }
        List<TrackPoint> hotPoints = trackPointMapper.selectList(
                new LambdaQueryWrapper<TrackPoint>()
                        .eq(TrackPoint::getRecordId, recordId)
                        .eq(TrackPoint::getUserId, userId)
                        .orderByAsc(TrackPoint::getSeq));
        Long archivedCount = trackPointArchiveMapper.selectCount(
                new LambdaQueryWrapper<TrackPointArchive>()
                        .eq(TrackPointArchive::getRecordId, recordId)
                        .eq(TrackPointArchive::getUserId, userId));
        if (!hotPoints.isEmpty() && archivedCount == 0) {
            trackPointArchiveMapper.insertBatch(hotPoints.stream()
                    .map(this::toArchive).toList());
        }
        if (!hotPoints.isEmpty()) {
            trackPointMapper.delete(new LambdaQueryWrapper<TrackPoint>()
                    .eq(TrackPoint::getRecordId, recordId)
                    .eq(TrackPoint::getUserId, userId));
        }
        migratedCounter.increment();
    }

    private TrackPointArchive toArchive(TrackPoint p) {
        TrackPointArchive a = new TrackPointArchive();
        a.setId(p.getId());
        a.setRecordId(p.getRecordId());
        a.setUserId(p.getUserId());
        a.setSeq(p.getSeq());
        a.setLat(p.getLat());
        a.setLng(p.getLng());
        a.setEle(p.getEle());
        a.setTs(p.getTs());
        a.setSpeed(p.getSpeed());
        return a;
    }

    private boolean markArchived(SportRecord record) {
        return sportRecordMapper.update(null, new LambdaUpdateWrapper<SportRecord>()
                .eq(SportRecord::getId, record.getId())
                .eq(SportRecord::getArchived, 0)
                .eq(SportRecord::getStatus, record.getStatus())
                .apply(record.getStatus() == RecordStatus.REJECTED.getCode(),
                        "initial_verdict_visible_at <= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL {0} DAY)",
                        appealWindowDays)
                .set(SportRecord::getArchived, 1)) == 1;
    }

    private boolean tryLockQuietly(RLock lock) {
        try {
            return lock.tryLock();
        } catch (RuntimeException ex) {
            log.warn("track archive tryLock error, skip round", ex);
            return false;
        }
    }

    private void unlockQuietly(RLock lock) {
        try {
            lock.unlock();
        } catch (RuntimeException ex) {
            log.warn("track archive unlock error", ex);
        }
    }
}
