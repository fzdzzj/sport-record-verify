package com.sportverify.leaderboard.controller;

import com.sportverify.api.leaderboard.dto.RecordSegmentResultsDTO;
import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.Result;
import com.sportverify.common.result.ResultCode;
import com.sportverify.leaderboard.service.RecordSegmentResultService;
import jakarta.servlet.http.HttpServletRequest;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * 记录详情页的正式赛段成绩入口。
 *
 * <p>对外路径 {@code GET /leaderboard/api/leaderboard/records/{recordId}/segments}
 * （网关 StripPrefix 后为 {@code /api/leaderboard/records/{recordId}/segments}）。
 * 归属校验沿用网关注入的 X-User-Id：鉴权开启时缺失头 401、非本人 403；关闭时与记录详情
 * 接口一致，可由显式 {@code userId} 降级查询，未提供则不校验归属。</p>
 */
@Slf4j
@RestController
@RequestMapping("/api/leaderboard")
@RequiredArgsConstructor
public class RecordSegmentResultController {

    private static final String HEADER_USER_ID = "X-User-Id";

    private final RecordSegmentResultService recordSegmentResultService;

    @Value("${app.auth.enabled:false}")
    private boolean authEnabled;

    @GetMapping("/records/{recordId}/segments")
    public Result<RecordSegmentResultsDTO> recordSegments(
            @PathVariable("recordId") Long recordId,
            @RequestParam(value = "userId", required = false) Long claimedUserId,
            HttpServletRequest request) {
        Long caller = resolveUserId(request, claimedUserId);
        return Result.success(recordSegmentResultService.recordResults(recordId, caller));
    }

    private Long resolveUserId(HttpServletRequest request, Long claimed) {
        if (authEnabled) {
            String header = request.getHeader(HEADER_USER_ID);
            if (header == null || header.isBlank()) {
                throw new BizException(ResultCode.UNAUTHORIZED, "缺少网关注入的 X-User-Id");
            }
            long tokenUserId;
            try {
                tokenUserId = Long.parseLong(header.trim());
            } catch (NumberFormatException e) {
                throw new BizException(ResultCode.UNAUTHORIZED, "X-User-Id 格式非法");
            }
            if (claimed != null && !claimed.equals(tokenUserId)) {
                log.warn("越权访问赛段成绩被拒：tokenUserId={}, claimed={}", tokenUserId, claimed);
                throw new BizException(ResultCode.FORBIDDEN);
            }
            return tokenUserId;
        }
        return claimed;
    }
}
