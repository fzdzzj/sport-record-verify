package com.sportverify.api.mapmatch;

import com.sportverify.api.mapmatch.dto.SegmentEffortDTO;
import com.sportverify.api.mapmatch.dto.SegmentDTO;
import com.sportverify.api.mapmatch.dto.SegmentMatchRequestDTO;
import com.sportverify.common.result.Result;
import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;

import java.util.List;

@FeignClient(name = "mapmatch-service", contextId = "segmentMatchApi", path = "/internal/segments")
public interface SegmentMatchApi {
    @PostMapping("/match")
    Result<List<SegmentEffortDTO>> match(@RequestBody SegmentMatchRequestDTO request);

    @GetMapping("/{id}/version")
    Result<Long> currentVersion(@PathVariable("id") long segmentId);

    /** 读取赛段元数据（名称等）；赛段不存在时 data 为 null。 */
    @GetMapping("/{id}")
    Result<SegmentDTO> segment(@PathVariable("id") long segmentId);
}
