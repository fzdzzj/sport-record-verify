package com.sportverify.verify.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sportverify.api.verify.dto.DecisionReasonDTO;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 把判定证据中的原始 ruleHits 归纳为当事人能看懂的简短原因。
 *
 * <p>原始证据的 detail 可能包含窗口序号、统计值等内部细节，不在这里直接透出。
 * 同一规则/级别合并为一条并记录出现次数，避免把几十条同规则命中直接倾倒给用户。</p>
 */
public final class DecisionReasonTranslator {

    private static final String HARD = "HARD";
    private static final String SOFT = "SOFT";
    private static final String INFO = "INFO";

    private static final Map<String, Copy> RULES = Map.ofEntries(
            Map.entry("R1_SPEED", new Copy("移动速度超出合理范围",
                    "轨迹中有持续一段明显快于所选运动的正常速度。")),
            Map.entry("R2_ACCEL", new Copy("速度变化异常",
                    "相邻轨迹点的速度变化过大，可能包含跳跃或漂移。")),
            Map.entry("R3_STAY", new Copy("长时间停留",
                    "轨迹中有较长时间位置几乎没有变化，可能并非连续运动。")),
            Map.entry("R4_DISTANCE", new Copy("轨迹距离比例异常",
                    "累计路程相对起终点直线距离偏大，可能包含绕行或距离计算异常。")),
            Map.entry("R5_OFFROAD", new Copy("偏离可通行路网",
                    "轨迹中有较大部分偏离常见道路或跑步路径。")),
            Map.entry("PREPROCESS_SUSPICIOUS", new Copy("轨迹采样质量不足",
                    "原始轨迹存在较多漂移点或有效采样不足。")));

    private static final Copy FALLBACK_REJECTED = new Copy("未通过运动真实性校验",
            "当前证据不足以证明这次运动轨迹真实有效，可查看详细原因或提交申诉。");
    private static final Copy FALLBACK_RULE = new Copy("其他真实性提示",
            "轨迹触发了未归类的真实性校验规则。");

    private DecisionReasonTranslator() {
    }

    /**
     * @param ruleHits  verification_result.rule_hits 的 JSON
     * @param objectMapper 与当前服务一致的 JSON 映射器
     * @return 去重、按首次出现顺序排列的简明原因；证据缺失或非拒绝且无命中时返回空列表
     */
    public static List<DecisionReasonDTO> translate(String ruleHits, ObjectMapper objectMapper) {
        if (ruleHits == null || ruleHits.isBlank()) {
            return List.of();
        }
        JsonNode root;
        try {
            root = objectMapper.readTree(ruleHits);
        } catch (Exception ignored) {
            return List.of();
        }
        if (root == null || root.isNull() || root.isMissingNode()) {
            return List.of();
        }

        LinkedHashMap<String, DecisionReasonDTO> merged = new LinkedHashMap<>();
        JsonNode hits = root.isArray() ? root : root.path("hits");
        if (hits.isArray()) {
            for (JsonNode hit : hits) {
                if (hit == null || !hit.isObject()) {
                    continue;
                }
                String rule = text(hit, "rule");
                String level = normalizeLevel(text(hit, "level"));
                Copy copy = RULES.getOrDefault(rule, FALLBACK_RULE);
                String key = (rule.isEmpty() ? "UNKNOWN" : rule) + "|" + level;
                DecisionReasonDTO existing = merged.get(key);
                if (existing == null) {
                    merged.put(key, new DecisionReasonDTO(rule.isEmpty() ? "UNKNOWN" : rule,
                            level, copy.title(), copy.detail(), 1));
                } else {
                    existing.setOccurrences(existing.getOccurrences() + 1);
                }
            }
        }
        if (merged.isEmpty() && "REJECTED".equalsIgnoreCase(root.path("verdict").asText())) {
            merged.put("UNSPECIFIED|" + INFO, new DecisionReasonDTO("UNSPECIFIED", INFO,
                    FALLBACK_REJECTED.title(), FALLBACK_REJECTED.detail(), 1));
        }
        return List.copyOf(merged.values());
    }

    private static String text(JsonNode node, String field) {
        JsonNode value = node.get(field);
        return value == null || value.isNull() ? "" : value.asText("").trim();
    }

    private static String normalizeLevel(String level) {
        String normalized = level == null ? "" : level.trim().toUpperCase(Locale.ROOT);
        if (HARD.equals(normalized) || SOFT.equals(normalized)) {
            return normalized;
        }
        return INFO;
    }

    private record Copy(String title, String detail) {
    }
}
