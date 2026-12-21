package com.sportverify.leaderboard.service;

import com.sportverify.api.record.RecordApi;
import com.sportverify.api.record.dto.LeaderboardRecordSource;
import com.sportverify.common.result.Result;
import com.sportverify.leaderboard.enums.ContributionStatus;
import com.sportverify.leaderboard.mapper.LeaderboardSourceMapper;
import jakarta.annotation.PostConstruct;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.List;

/** Refreshes leaderboard-owned projections from the record service's versioned source API. */
@Service
public class LeaderboardSourceSync {
    private final RecordApi recordApi;
    private final LeaderboardSourceMapper mapper;
    private final TransactionTemplate transaction;
    private final boolean enabled;

    public LeaderboardSourceSync(RecordApi recordApi, LeaderboardSourceMapper mapper,
                                PlatformTransactionManager transactionManager,
                                @Value("${leaderboard.projection.enabled:false}") boolean enabled) {
        this.recordApi = recordApi;
        this.mapper = mapper;
        this.transaction = new TransactionTemplate(transactionManager);
        this.enabled = enabled;
    }

    public boolean enabled() {
        return enabled;
    }

    @PostConstruct
    void ensureLocalSchema() {
        if (enabled && !"leaderboard_db".equals(mapper.currentSchema())) {
            throw new IllegalStateException("Projection mode requires the leaderboard_db data source");
        }
    }

    public List<Long> remoteIds(long afterId, int limit) {
        return requireSuccess(recordApi.leaderboardSourceIds(afterId, limit));
    }

    public List<Long> localIds(long afterId, int limit) {
        return mapper.localIds(afterId, limit, ContributionStatus.ACTIVE.getCode());
    }

    public void refresh(long recordId, int eventVersion) {
        LeaderboardRecordSource source = requireSuccess(recordApi.leaderboardSource(recordId));
        if (source != null && source.getVersion() < eventVersion) {
            throw new IllegalStateException("Record source has not reached event version: " + recordId);
        }
        transaction.executeWithoutResult(tx -> save(recordId, eventVersion, source));
    }

    private void save(long recordId, int eventVersion, LeaderboardRecordSource source) {
        Integer currentVersion = mapper.currentVersion(recordId);
        if (source == null) {
            LeaderboardRecordSource tombstone = new LeaderboardRecordSource();
            tombstone.setId(recordId);
            tombstone.setVersion(Math.max(eventVersion, currentVersion == null ? 0 : currentVersion));
            mapper.saveRecord(tombstone);
            mapper.deleteClub(recordId);
            return;
        }
        if (currentVersion != null && currentVersion > source.getVersion()) {
            return;
        }
        mapper.saveRecord(source);
        if (source.getClubId() == null || !Integer.valueOf(0).equals(source.getVisibility())) {
            mapper.deleteClub(recordId);
        } else {
            mapper.saveClub(source);
        }
    }

    private static <T> T requireSuccess(Result<T> result) {
        if (result == null || result.getCode() != 0) {
            throw new IllegalStateException("Record source unavailable");
        }
        return result.getData();
    }
}
