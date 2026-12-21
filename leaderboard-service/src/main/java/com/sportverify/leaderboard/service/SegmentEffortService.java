package com.sportverify.leaderboard.service;

import com.sportverify.api.mapmatch.SegmentMatchApi;
import com.sportverify.api.mapmatch.dto.MapMatchPointDTO;
import com.sportverify.api.mapmatch.dto.SegmentEffortDTO;
import com.sportverify.api.mapmatch.dto.SegmentLeaderboardDTO;
import com.sportverify.api.mapmatch.dto.SegmentMatchRequestDTO;
import com.sportverify.api.record.RecordApi;
import com.sportverify.api.record.RecordStatus;
import com.sportverify.api.record.RecordVisibility;
import com.sportverify.api.record.dto.LeaderboardRecordSource;
import com.sportverify.api.record.dto.RecordWithPointsDTO;
import com.sportverify.api.record.dto.TrackPointDTO;
import com.sportverify.common.result.Result;
import com.sportverify.leaderboard.mapper.SegmentEffortMapper;
import com.sportverify.leaderboard.mapper.SegmentEffortMapper.Job;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.math.BigDecimal;
import java.util.List;
import java.util.Objects;

@Slf4j
@Service
public class SegmentEffortService {
    private static final BigDecimal MIN_COVERAGE = new BigDecimal("0.8000");

    private final RecordApi records;
    private final SegmentMatchApi segments;
    private final SegmentEffortMapper mapper;
    private final LeaderboardSourceSync sourceSync;
    private final TransactionTemplate transaction;
    @Value("${leaderboard.scheduler.enabled:true}")
    private boolean schedulerEnabled = true;

    public SegmentEffortService(RecordApi records, SegmentMatchApi segments, SegmentEffortMapper mapper,
                                LeaderboardSourceSync sourceSync, PlatformTransactionManager transactionManager) {
        this.records = records;
        this.segments = segments;
        this.mapper = mapper;
        this.sourceSync = sourceSync;
        this.transaction = new TransactionTemplate(transactionManager);
    }

    public boolean enabled() {
        return sourceSync.enabled();
    }

    public void enqueue(long recordId, int version) {
        mapper.enqueue(recordId, version);
    }

    public List<SegmentLeaderboardDTO> best(long segmentId, Long version, int size) {
        Long currentVersion = checked(segments.currentVersion(segmentId));
        if (currentVersion == null || (version != null && version > currentVersion)) {
            return List.of();
        }
        return mapper.best(segmentId, version == null ? currentVersion : version, size);
    }

    @Scheduled(fixedDelayString = "${leaderboard.segment.interval-ms:3000}", initialDelay = 10000)
    void process() {
        if (!schedulerEnabled || !enabled()) {
            return;
        }
        for (Job job : mapper.due()) {
            try {
                process(job);
            } catch (RuntimeException e) {
                mapper.defer(job.recordId(), job.recordVersion());
                log.warn("赛段成绩待重试，recordId={}, version={}", job.recordId(), job.recordVersion(), e);
            }
        }
    }

    private void process(Job job) {
        LeaderboardRecordSource record = checked(records.leaderboardSource(job.recordId()));
        if (record != null && record.getVersion() != job.recordVersion()) {
            if (record.getVersion() > job.recordVersion()) {
                enqueue(job.recordId(), record.getVersion());
                return;
            }
            throw new IllegalStateException("record source has not reached expected version");
        }
        List<SegmentEffortDTO> efforts = eligible(record) ? findEfforts(record) : List.of();
        transaction.executeWithoutResult(tx -> {
            if (!Objects.equals(mapper.pendingVersion(job.recordId()), job.recordVersion())) {
                return;
            }
            mapper.removeRecord(job.recordId());
            for (SegmentEffortDTO effort : efforts) {
                mapper.insert(effort, job.recordVersion());
            }
            mapper.complete(job.recordId(), job.recordVersion());
        });
    }

    private List<SegmentEffortDTO> findEfforts(LeaderboardRecordSource record) {
        RecordWithPointsDTO details = checked(records.getRecordWithPoints(record.getId()));
        if (details == null || details.getRecord() == null
                || !Objects.equals(details.getRecord().getVersion(), record.getVersion())) {
            throw new IllegalStateException("trajectory snapshot changed while matching segment");
        }
        if (details.getPoints() == null || details.getPoints().size() < 2) {
            return List.of();
        }
        SegmentMatchRequestDTO request = new SegmentMatchRequestDTO();
        request.setRecordId(record.getId());
        request.setUserId(record.getUserId());
        request.setSportType(record.getSportType());
        request.setPoints(details.getPoints().stream().map(SegmentEffortService::mapPoint).toList());
        return checked(segments.match(request));
    }

    private boolean eligible(LeaderboardRecordSource record) {
        return record != null && Objects.equals(record.getVisibility(), RecordVisibility.PUBLIC.getCode())
                && (Objects.equals(record.getStatus(), RecordStatus.PASSED.getCode())
                    || Objects.equals(record.getStatus(), RecordStatus.RE_PASSED.getCode()))
                && record.getSportType() != null && record.getVerifiedDistanceKm() != null
                && record.getVerifiedDistanceKm().signum() > 0 && record.getValidCoverageRatio() != null
                && record.getValidCoverageRatio().compareTo(MIN_COVERAGE) >= 0;
    }

    private static MapMatchPointDTO mapPoint(TrackPointDTO source) {
        MapMatchPointDTO mapped = new MapMatchPointDTO();
        mapped.setSeq(source.getSeq());
        mapped.setLat(source.getLat() == null ? null : source.getLat().doubleValue());
        mapped.setLng(source.getLng() == null ? null : source.getLng().doubleValue());
        mapped.setTs(source.getTs());
        return mapped;
    }

    private static <T> T checked(Result<T> response) {
        if (response == null || response.getCode() != 0) {
            throw new IllegalStateException("Segment worker dependency failed");
        }
        return response.getData();
    }
}
