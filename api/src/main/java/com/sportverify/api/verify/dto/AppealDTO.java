package com.sportverify.api.verify.dto;

import lombok.Data;

import java.io.Serializable;
import java.time.LocalDateTime;

/**
 * 申诉单 DTO（verify-api 契约）。
 *
 * <p>对应 verify_db.appeal；record_id 唯一（uk_record），
 * 同一记录最多一张申诉单（规范「申诉提交」）。</p>
 */
@Data
public class AppealDTO implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 审核库申诉 ID。记录服务已受理、尚未确认建单时可为空。 */
    private Long id;

    /** 申诉的记录 */
    private Long recordId;

    /** 申诉用户 */
    private Long userId;

    /** 申诉理由 */
    private String reason;

    /** 状态：0 PENDING，1 RE_PASSED，2 RE_CONFIRMED（AppealStatus.code） */
    private Integer status;

    /** 复核操作人 */
    private String operator;

    /** 终判理由（将向记录所有者公开；管理员可不填，但页面会提示补充）。 */
    private String recheckResult;

    /** 创建时间 */
    private LocalDateTime createdAt;

    /** 终判时间；待审单为空。 */
    private LocalDateTime reviewedAt;
}
