package com.sportverify.record.service;

import com.sportverify.api.record.dto.TrackPointDTO;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.LocalDateTime;
import java.util.HexFormat;
import java.util.List;

/**
 * 活动身份指纹（record-activity-v1）：同一用户重复导入同一活动时，忽略 requestId、文件名、
 * visibility、speed 与 ele，仅基于「已推导/解析后的业务内容」定位原记录。
 *
 * <p>字段顺序固定：版本前缀、规范化 sportType、startTime、endTime、distance、duration、
 * points 数量，以及每点的 seq/lat/lng/ts。每个字段带存在性标记与 NUL 终止符，null 与空值
 * 不会混淆；BigDecimal 统一 stripTrailingZeros 后按规范十进制串编码（0 与 0.00 等价）。</p>
 */
final class ActivityFingerprint {

    private static final String VERSION = "record-activity-v1";

    private ActivityFingerprint() {
    }

    /**
     * @param sportType 已规范化的运动类型 code
     * @param startTime 已推导的开始时间（东八墙钟，与落库值一致）
     * @param endTime   已推导的结束时间
     * @param distance  已推导的距离（公里）
     * @param duration  已推导的时长（秒）
     * @param points    轨迹点（seq 为空时按列表下标作为落库 seq）
     */
    static String of(int sportType, LocalDateTime startTime, LocalDateTime endTime,
                     BigDecimal distance, Integer duration, List<TrackPointDTO> points) {
        MessageDigest digest = newDigest();
        field(digest, VERSION);
        field(digest, sportType);
        field(digest, startTime);
        field(digest, endTime);
        field(digest, distance);
        field(digest, duration);
        field(digest, points == null ? null : points.size());
        if (points != null) {
            for (int i = 0; i < points.size(); i++) {
                TrackPointDTO point = points.get(i);
                if (point == null) {
                    throw new IllegalArgumentException("轨迹点不能为空");
                }
                field(digest, point.getSeq() != null ? point.getSeq() : i);
                field(digest, point.getLat());
                field(digest, point.getLng());
                field(digest, point.getTs());
            }
        }
        return HexFormat.of().formatHex(digest.digest());
    }

    /** null 用标记 0，值用标记 1 + 规范文本 + NUL，保证 null 与任何值（含空串）不混淆。 */
    private static void field(MessageDigest digest, Object value) {
        if (value == null) {
            digest.update((byte) 0);
            return;
        }
        digest.update((byte) 1);
        String canonical = value instanceof BigDecimal decimal
                ? decimal.stripTrailingZeros().toPlainString()
                : value.toString();
        digest.update(canonical.getBytes(StandardCharsets.UTF_8));
        digest.update((byte) 0);
    }

    private static MessageDigest newDigest() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }
}
