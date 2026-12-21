package com.sportverify.leaderboard.service;

import com.sportverify.api.mapmatch.dto.SegmentLeaderboardDTO;
import com.sportverify.api.user.UserApi;
import com.sportverify.api.user.dto.UserDTO;
import com.sportverify.common.result.Result;
import com.sportverify.leaderboard.controller.LeaderboardController;
import com.sportverify.leaderboard.mapper.ClubDistanceContributionMapper;
import com.sportverify.leaderboard.mapper.LeaderboardContributionMapper;
import com.sportverify.leaderboard.mapper.LeaderboardDailySummaryMapper;
import com.sportverify.leaderboard.mapper.SegmentEffortMapper;
import com.sportverify.leaderboard.mapper.SportRecordMapper;
import com.sportverify.api.mapmatch.SegmentMatchApi;
import com.sportverify.api.record.RecordApi;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.redisson.api.RedissonClient;
import org.springframework.cache.CacheManager;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ZSetOperations;
import org.springframework.data.redis.core.ZSetOperations.TypedTuple;
import org.springframework.http.MediaType;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.PlatformTransactionManager;

import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** 验证旧赛段上报已关闭，以及历史查询的顺序和字段口径。 */
class LeaderboardSegmentTest {

    private static final String KEY = LeaderboardService.SEGMENT_ZSET_KEY_PREFIX + 1;

    private SportRecordMapper sportRecordMapper;
    private StringRedisTemplate redis;
    private ZSetOperations<String, String> zSetOps;
    private UserApi userApi;
    private LeaderboardService service;

    @BeforeEach
    @SuppressWarnings("unchecked")
    void setUp() {
        sportRecordMapper = mock(SportRecordMapper.class);
        redis = mock(StringRedisTemplate.class);
        zSetOps = mock(ZSetOperations.class);
        userApi = mock(UserApi.class);
        when(redis.opsForZSet()).thenReturn(zSetOps);
        service = new LeaderboardService(sportRecordMapper, mock(LeaderboardContributionMapper.class),
                mock(LeaderboardDailySummaryMapper.class), redis, mock(RedissonClient.class),
                userApi, mock(CacheManager.class), mock(ClubDistanceContributionMapper.class));
    }

    @Test
    void getSegmentLeaderboard_returnsHistoricalTimesWithoutRecordOrPace() {
        when(zSetOps.rangeWithScores(KEY, 0, 49L)).thenReturn(new LinkedHashSet<>(List.of(
                TypedTuple.of("2", 300.0), TypedTuple.of("1", 360.0))));
        UserDTO first = new UserDTO();
        first.setId(2L);
        first.setNickname("跑者乙");
        when(userApi.listUsersByIds(List.of(2L, 1L))).thenReturn(Result.success(List.of(first)));

        List<SegmentLeaderboardDTO> board = service.getSegmentLeaderboard(1L, 50);

        assertEquals(2, board.size());
        SegmentLeaderboardDTO firstRow = board.get(0);
        assertEquals(1, firstRow.getRank());
        assertEquals(2L, firstRow.getUserId());
        assertEquals("跑者乙", firstRow.getNickname());
        assertEquals(300L, firstRow.getElapsedSeconds());
        assertEquals(0L, firstRow.getRecordId());
        assertEquals("-", firstRow.getPaceFormatted());
        assertEquals(2, board.get(1).getRank());
        assertEquals("用户1", board.get(1).getNickname());
        assertEquals(360L, board.get(1).getElapsedSeconds());
        verify(redis, never()).opsForHash();
        verifyNoInteractions(sportRecordMapper);
    }

    @Test
    void getSegmentLeaderboard_emptyBoardReturnsEmptyList() {
        when(zSetOps.rangeWithScores(KEY, 0, 49L)).thenReturn(Set.of());
        assertTrue(service.getSegmentLeaderboard(1L, 50).isEmpty());
        verifyNoInteractions(userApi);
    }

    @Test
    void segmentWorkerSkipsWhenSchedulerDisabled() {
        SegmentEffortMapper mapper = mock(SegmentEffortMapper.class);
        LeaderboardSourceSync sourceSync = mock(LeaderboardSourceSync.class);
        when(sourceSync.enabled()).thenReturn(true);
        SegmentEffortService worker = new SegmentEffortService(mock(RecordApi.class),
                mock(SegmentMatchApi.class), mapper, sourceSync, mock(PlatformTransactionManager.class));
        ReflectionTestUtils.setField(worker, "schedulerEnabled", false);

        worker.process();

        verifyNoInteractions(mapper);
    }

    @Test
    void getSegmentLeaderboard_normalizesSizeToDefaultAndCap() {
        when(zSetOps.rangeWithScores(anyString(), anyLong(), anyLong())).thenReturn(Set.of());
        service.getSegmentLeaderboard(1L, 0);
        verify(zSetOps).rangeWithScores(KEY, 0, 49L);
        service.getSegmentLeaderboard(1L, 2000);
        verify(zSetOps).rangeWithScores(KEY, 0, 999L);
    }

    @Test
    void legacySegmentSubmission_returnsGoneWithoutCallingService() throws Exception {
        LeaderboardService mockService = mock(LeaderboardService.class);
        MockMvcBuilders.standaloneSetup(new LeaderboardController(mockService))
                .build()
                .perform(post("/api/leaderboard/segments/1/effort")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"recordId":55,"userId":100,"elapsedSeconds":480}
                                """))
                .andExpect(status().isGone())
                .andExpect(jsonPath("$.code").value(410));
        verifyNoInteractions(mockService);
    }
}
