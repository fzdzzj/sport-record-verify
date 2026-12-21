package com.sportverify.api.event;

import java.time.LocalDateTime;

/** 已经在记录库提交的状态变更。删除事件的 status 为空。 */
public record RecordStatusChanged(String eventId, long recordId, long userId, int recordVersion,
                                  Integer status, LocalDateTime occurredAt) {

    public static final String TAG = "RECORD_STATUS_CHANGED";
    public static final String VISIBILITY_TAG = "RECORD_VISIBILITY_CHANGED";
    public static final String CLUB_TAG = "CLUB_CONTRIBUTION_CHANGED";

    public static boolean isProjectionTag(String tag) {
        return TAG.equals(tag) || VISIBILITY_TAG.equals(tag) || CLUB_TAG.equals(tag);
    }
}
