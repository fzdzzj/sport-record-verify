package com.sportverify.leaderboard.controller;

import com.sportverify.api.leaderboard.dto.RecordSegmentResultsDTO;
import com.sportverify.common.exception.BizException;
import com.sportverify.common.exception.GlobalExceptionHandler;
import com.sportverify.common.result.ResultCode;
import com.sportverify.leaderboard.service.RecordSegmentResultService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 记录赛段成绩入口的鉴权与响应契约。
 */
class RecordSegmentResultControllerTest {

    private RecordSegmentResultService service;
    private RecordSegmentResultController controller;

    @BeforeEach
    void setUp() {
        service = mock(RecordSegmentResultService.class);
        controller = new RecordSegmentResultController(service);
        ReflectionTestUtils.setField(controller, "authEnabled", true);
    }

    private static RecordSegmentResultsDTO sample() {
        RecordSegmentResultsDTO view = new RecordSegmentResultsDTO();
        view.setRecordId(42L);
        view.setRecordVersion(5);
        view.setEligible(true);
        view.setStatus(RecordSegmentResultsDTO.STATUS_VERIFIED);
        view.setPending(false);
        return view;
    }

    @Test
    void usesGatewayUserId_andReturnsServerState() throws Exception {
        when(service.recordResults(42L, 100L)).thenReturn(sample());

        MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new GlobalExceptionHandler())
                .build()
                .perform(get("/api/leaderboard/records/42/segments").header("X-User-Id", "100"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0))
                .andExpect(jsonPath("$.data.recordId").value(42))
                .andExpect(jsonPath("$.data.status").value("VERIFIED"))
                .andExpect(jsonPath("$.data.eligible").value(true));
        verify(service).recordResults(42L, 100L);
    }

    @Test
    void authEnabled_missingHeader_returns401() throws Exception {
        MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new GlobalExceptionHandler())
                .build()
                .perform(get("/api/leaderboard/records/42/segments"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value(1001));
        verifyNoInteractions(service);
    }

    @Test
    void authEnabled_invalidHeader_returns401() throws Exception {
        MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new GlobalExceptionHandler())
                .build()
                .perform(get("/api/leaderboard/records/42/segments").header("X-User-Id", "abc"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value(1001));
        verifyNoInteractions(service);
    }

    @Test
    void authEnabled_claimedUserMismatch_returns403() throws Exception {
        MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new GlobalExceptionHandler())
                .build()
                .perform(get("/api/leaderboard/records/42/segments")
                        .header("X-User-Id", "100")
                        .queryParam("userId", "200"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(1002));
        verifyNoInteractions(service);
    }

    @Test
    void nonOwnerForbiddenFromService_returns403() throws Exception {
        when(service.recordResults(42L, 100L))
                .thenThrow(new BizException(ResultCode.FORBIDDEN));

        MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new GlobalExceptionHandler())
                .build()
                .perform(get("/api/leaderboard/records/42/segments").header("X-User-Id", "100"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(1002));
    }

    @Test
    void deletedRecord_returns404FromService() throws Exception {
        when(service.recordResults(42L, 100L))
                .thenThrow(new BizException(ResultCode.RECORD_NOT_FOUND));

        MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new GlobalExceptionHandler())
                .build()
                .perform(get("/api/leaderboard/records/42/segments").header("X-User-Id", "100"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value(3001));
    }

    @Test
    void authDisabled_passesExplicitUserId() throws Exception {
        ReflectionTestUtils.setField(controller, "authEnabled", false);
        when(service.recordResults(42L, 100L)).thenReturn(sample());

        MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new GlobalExceptionHandler())
                .build()
                .perform(get("/api/leaderboard/records/42/segments").queryParam("userId", "100"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value("VERIFIED"));
        verify(service).recordResults(42L, 100L);
    }

    @Test
    void authDisabled_withoutClaim_passesNullCaller() throws Exception {
        ReflectionTestUtils.setField(controller, "authEnabled", false);
        when(service.recordResults(42L, null)).thenReturn(sample());

        MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new GlobalExceptionHandler())
                .build()
                .perform(get("/api/leaderboard/records/42/segments"))
                .andExpect(status().isOk());
        verify(service).recordResults(42L, null);
    }
}
