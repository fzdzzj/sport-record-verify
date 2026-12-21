package com.sportverify.record.entity;

import lombok.Data;

import java.time.LocalDateTime;

@Data
public class RecordOutboxEntry {
    private String eventId;
    private Long recordId;
    private Long userId;
    private String eventType;
    private Integer recordVersion;
    private Integer recordStatus;
    private String traceId;
    private LocalDateTime createdAt;
    private int attempts;
}
