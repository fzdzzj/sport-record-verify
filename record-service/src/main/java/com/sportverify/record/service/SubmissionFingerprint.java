package com.sportverify.record.service;

import com.sportverify.api.record.dto.RecordSubmitDTO;
import com.sportverify.api.record.dto.TrackPointDTO;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

/** Canonical fingerprint of the submitted fields, excluding server-assigned identifiers. */
final class SubmissionFingerprint {
    private SubmissionFingerprint() {
    }

    static String of(RecordSubmitDTO dto, int sportType, int visibility) {
        MessageDigest digest = newDigest();
        field(digest, "record-submit-v1");
        field(digest, sportType);
        field(digest, visibility);
        field(digest, dto.getStartTime());
        field(digest, dto.getEndTime());
        field(digest, dto.getDistance());
        field(digest, dto.getDuration());
        field(digest, dto.getPoints() == null ? null : dto.getPoints().size());
        if (dto.getPoints() != null) {
            for (TrackPointDTO point : dto.getPoints()) {
                if (point == null) {
                    throw new IllegalArgumentException("轨迹点不能为空");
                }
                field(digest, point.getSeq());
                field(digest, point.getLat());
                field(digest, point.getLng());
                field(digest, point.getTs());
                field(digest, point.getSpeed());
                // 兼容旧记录：无海拔时绝不追加字段，哈希与历史算法逐字节一致；有海拔（含 0）
                // 才在 speed 后追加一个分隔字段，使含/不含 ele 的申报可区分。
                if (point.getEle() != null) {
                    field(digest, point.getEle());
                }
            }
        }
        return HexFormat.of().formatHex(digest.digest());
    }

    private static void field(MessageDigest digest, Object value) {
        if (value != null) {
            String canonical = value instanceof BigDecimal decimal ? decimal.stripTrailingZeros().toString()
                    : value.toString();
            digest.update(canonical.getBytes(StandardCharsets.UTF_8));
        }
        // Only fixed identifiers, date/time and numeric values enter this format.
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
