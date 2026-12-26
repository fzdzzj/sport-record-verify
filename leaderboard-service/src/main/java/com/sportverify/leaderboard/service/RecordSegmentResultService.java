package com.sportverify.leaderboard.service;

import com.sportverify.api.leaderboard.dto.RecordSegmentResultsDTO;
import com.sportverify.api.mapmatch.SegmentMatchApi;
import com.sportverify.api.mapmatch.dto.SegmentDTO;
import com.sportverify.api.record.RecordApi;
import com.sportverify.api.record.dto.LeaderboardRecordSource;
import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.Result;
import com.sportverify.common.result.ResultCode;
import com.sportverify.leaderboard.mapper.SegmentEffortMapper;
import com.sportverify.leaderboard.mapper.SegmentEffortMapper.JobState;
import com.sportverify.leaderboard.mapper.SegmentEffortMapper.SegmentResultRow;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

/**
 * 按运动记录读取正式赛段成绩。
 *
 * <p>读取顺序：记录当前版本/资格（record-service 权威快照）→ 当前版本的赛段核验任务状态 →
 * 当前版本已持久化的成绩。旧版本成绩在记录版本变化后不会被当作当前正式成绩返回；
 * 私密、删除或改判后记录立即不具备资格，正式榜查询也会在 SQL 中排除这些记录。</p>
 */
@Slf4j
@Service
public class RecordSegmentResultService {

    private final RecordApi records;
    private final SegmentMatchApi segments;
    private final SegmentEffortMapper mapper;
    private final LeaderboardSourceSync sourceSync;

    public RecordSegmentResultService(RecordApi records, SegmentMatchApi segments,
                                      SegmentEffortMapper mapper, LeaderboardSourceSync sourceSync) {
        this.records = records;
        this.segments = segments;
        this.mapper = mapper;
        this.sourceSync = sourceSync;
    }

    /**
     * 查询某条记录当前版本的正式赛段成绩视图。
     *
     * @param recordId 记录 ID
     * @param caller   当前用户 ID（鉴权开启时为网关注入；null 表示旧降级模式不校验归属）
     */
    public RecordSegmentResultsDTO recordResults(long recordId, Long caller) {
        LeaderboardRecordSource record = checked(records.leaderboardSource(recordId));
        if (record == null) {
            throw new BizException(ResultCode.RECORD_NOT_FOUND);
        }
        if (caller != null && !Objects.equals(caller, record.getUserId())) {
            throw new BizException(ResultCode.FORBIDDEN);
        }

        RecordSegmentResultsDTO view = new RecordSegmentResultsDTO();
        view.setRecordId(recordId);
        view.setRecordVersion(record.getVersion());
        String reason = SegmentFormalEligibility.ineligibleReason(record);
        view.setEligible(reason == null);
        view.setIneligibleReason(reason);
        view.setIneligibleMessage(reason == null ? null
                : SegmentFormalEligibility.ineligibleMessage(record, reason));

        if (!sourceSync.enabled()) {
            view.setStatus(RecordSegmentResultsDTO.STATUS_DISABLED);
            view.setPending(false);
            return view;
        }
        if (reason != null) {
            view.setStatus(RecordSegmentResultsDTO.STATUS_INELIGIBLE);
            view.setPending(false);
            return view;
        }

        JobState job = mapper.jobState(recordId);
        boolean pending = job == null || job.recordVersion() < record.getVersion()
                || job.completedVersion() < record.getVersion();
        view.setPending(pending);
        if (pending) {
            view.setStatus(RecordSegmentResultsDTO.STATUS_PENDING);
            return view;
        }

        List<RecordSegmentResultsDTO.SegmentResult> items = new ArrayList<>();
        for (SegmentResultRow row : mapper.effortsForRecord(recordId, record.getVersion())) {
            items.add(toItem(recordId, row));
        }
        view.setSegments(items);
        view.setStatus(RecordSegmentResultsDTO.STATUS_VERIFIED);
        return view;
    }

    private RecordSegmentResultsDTO.SegmentResult toItem(long recordId, SegmentResultRow row) {
        RecordSegmentResultsDTO.SegmentResult item = new RecordSegmentResultsDTO.SegmentResult();
        item.setSegmentId(row.segmentId());
        item.setSegmentVersion(row.segmentVersion());
        item.setSegmentLengthMeters(row.segmentLengthMeters());
        item.setElapsedSeconds(row.elapsedSeconds());
        try {
            Result<SegmentDTO> response = segments.segment(row.segmentId());
            if (response != null && response.getCode() == 0 && response.getData() != null) {
                item.setSegmentName(response.getData().getName());
            }
        } catch (RuntimeException e) {
            log.warn("赛段名称暂不可用，仅返回成绩原子数据：recordId={}, segmentId={}",
                    recordId, row.segmentId(), e);
        }
        try {
            item.setCurrentSegmentVersion(checked(segments.currentVersion(row.segmentId())));
        } catch (RuntimeException e) {
            log.warn("赛段当前版本暂不可用：recordId={}, segmentId={}", recordId, row.segmentId(), e);
        }
        return item;
    }

    private static <T> T checked(Result<T> response) {
        if (response == null || response.getCode() != 0) {
            throw new IllegalStateException("Segment result dependency failed");
        }
        return response.getData();
    }
}
