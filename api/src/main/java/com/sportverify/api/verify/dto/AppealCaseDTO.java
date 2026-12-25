package com.sportverify.api.verify.dto;

import com.sportverify.api.record.dto.SportRecordDTO;
import lombok.Data;

import java.io.Serializable;

/**
 * 管理员申诉案件同屏视图（仅管理端使用）。
 *
 * <p>包含原始初判证据、用户申诉理由和其当前记录摘要；终判操作仍走原有
 * {@code POST /admin/api/appeals/{id}/review}。</p>
 */
@Data
public class AppealCaseDTO implements Serializable {

    private static final long serialVersionUID = 1L;

    private AppealDTO appeal;

    /** 含原始 ruleHits 与面向用户的 decisionReasons。 */
    private VerificationResultDTO verification;

    private SportRecordDTO record;
}
