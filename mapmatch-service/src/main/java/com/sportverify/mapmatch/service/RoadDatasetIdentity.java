package com.sportverify.mapmatch.service;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.List;
import java.util.regex.Pattern;

/**
 * 路网数据集身份（road_dataset_id / source_osm_sha256）的规范化与解析。
 *
 * <p>实际路网 ID 只由「实际导入的边集」决定：每条 road_edge 一行 TSV（制表符分隔）
 * {@code osm_way_id<TAB>highway_type<TAB>road_level<TAB>ST_AsText(geom)}，按全序键
 * {@code (osm_way_id ASC, highway_type COLLATE "C" ASC, road_level ASC,
 * ST_AsText(geom) COLLATE "C" ASC)} 排序，LF 连接且末尾 LF；
 * {@code road_dataset_id = "sports-roadnet:v1:" + SHA-256(canonical TSV UTF-8)}。
 * 同一 osm_way_id 的多条不同边都各占一行，因此不会因只按 osm_way_id 排序而抖动。</p>
 *
 * <p>source_osm_sha256 是原始 OSM XML 文件字节的 SHA-256，与边集内容无关；
 * 两版导入可共享同一个源哈希而拥有不同的实际路网 ID。API/证据/元数据统一存
 * 裸 64 位小写十六进制（不带 {@code sha256:} 前缀）。</p>
 */
final class RoadDatasetIdentity {

    /** 实际路网 ID 前缀：版本化摘要，后接 64 位小写十六进制。 */
    static final String ROAD_DATASET_ID_PREFIX = "sports-roadnet:v1:";

    /** 旧版表注释前缀：sports-dataset:<旧 roadDatasetVersion>。 */
    static final String LEGACY_COMMENT_PREFIX = "sports-dataset:";

    /** 源哈希可接受的旧前缀（API/证据输出会去掉）。 */
    static final String SOURCE_SHA256_PREFIX = "sha256:";

    private static final Pattern HEX64 = Pattern.compile("^[0-9a-f]{64}$");

    private RoadDatasetIdentity() {
    }

    /**
     * 一条实际导入道路边（摘要输入）。
     *
     * @param osmWayId OSM way 原始 ID
     * @param highwayType OSM highway 标签原值
     * @param roadLevel 道路等级 1-5
     * @param geomWkt ST_AsText(geom) 的 WKT 文本
     */
    record Edge(long osmWayId, String highwayType, int roadLevel, String geomWkt) {
    }

    /**
     * 新元数据行解析结果。
     *
     * @param roadDatasetId 规范化的实际路网 ID
     * @param sourceOsmSha256 裸 64 位小写十六进制源文件哈希
     */
    record Metadata(String roadDatasetId, String sourceOsmSha256) {
    }

    /**
     * 表注释解析结果。
     *
     * @param legacyPrefixed 注释是否带旧 sports-dataset: 前缀
     * @param legacyVersion 旧 API roadDatasetVersion 兼容镜像（旧注释后缀原样保留）
     * @param sourceOsmSha256 仅旧 sports-dataset:sha256:&lt;64hex&gt; 注释时非空
     * @param explicitRoadDatasetId 注释里已给出的实际 ID（新格式，或 sports-dataset:sports-roadnet:v1:&lt;hex&gt;）
     */
    record ParsedComment(boolean legacyPrefixed, String legacyVersion, String sourceOsmSha256, String explicitRoadDatasetId) {
        static ParsedComment empty() {
            return new ParsedComment(false, null, null, null);
        }
    }

    /**
     * 规范化 TSV：全序排序后每条边一行 {@code id<TAB>type<TAB>level<TAB>wkt\n}；无行时为空串。
     */
    static String canonicalTsv(List<Edge> edges) {
        List<Edge> sorted = new ArrayList<>(edges);
        sorted.sort(RoadDatasetIdentity::compareEdge);
        StringBuilder sb = new StringBuilder();
        for (Edge e : sorted) {
            sb.append(e.osmWayId()).append('\t')
                    .append(e.highwayType()).append('\t')
                    .append(e.roadLevel()).append('\t')
                    .append(e.geomWkt()).append('\n');
        }
        return sb.toString();
    }

    /** 与 PostgreSQL ORDER BY 全序键一致：数值升序，文本按 COLLATE "C"（UTF-8 字节无符号）。 */
    private static int compareEdge(Edge a, Edge b) {
        int c = Long.compare(a.osmWayId(), b.osmWayId());
        if (c != 0) {
            return c;
        }
        c = compareUtf8(a.highwayType(), b.highwayType());
        if (c != 0) {
            return c;
        }
        c = Integer.compare(a.roadLevel(), b.roadLevel());
        if (c != 0) {
            return c;
        }
        return compareUtf8(a.geomWkt(), b.geomWkt());
    }

    /** PostgreSQL COLLATE "C" 等价：按 UTF-8 字节无符号比较（不受 JVM 区域设置影响）。 */
    private static int compareUtf8(String a, String b) {
        return Arrays.compareUnsigned(a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
    }

    /** 边集摘要：SHA-256(canonical TSV UTF-8)，裸 64 位小写十六进制。 */
    static String edgeSetDigest(List<Edge> edges) {
        return sha256Hex(canonicalTsv(edges).getBytes(StandardCharsets.UTF_8));
    }

    /** 实际路网 ID：sports-roadnet:v1:<edgeSetDigest>。 */
    static String roadDatasetId(List<Edge> edges) {
        return ROAD_DATASET_ID_PREFIX + edgeSetDigest(edges);
    }

    static String sha256Hex(byte[] bytes) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(digest.digest(bytes));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("JDK 缺少 SHA-256 实现", e);
        }
    }

    /**
     * 源哈希归一化：接受裸 64 位小写十六进制或带 {@code sha256:} 前缀的旧值；
     * 其余（例如 62 位、64 位大写、非 hex）返回 null，不把它冒充成源 SHA。
     */
    static String normalizeSourceOsmSha256(String raw) {
        if (raw == null) {
            return null;
        }
        String value = raw.trim();
        if (value.startsWith(SOURCE_SHA256_PREFIX)) {
            value = value.substring(SOURCE_SHA256_PREFIX.length());
        }
        return HEX64.matcher(value).matches() ? value : null;
    }

    /** 校验实际路网 ID 形态：sports-roadnet:v1:<64 位小写 hex>。 */
    static boolean isRoadDatasetId(String value) {
        return value != null
                && value.startsWith(ROAD_DATASET_ID_PREFIX)
                && HEX64.matcher(value.substring(ROAD_DATASET_ID_PREFIX.length())).matches();
    }

    /**
     * 解析新元数据行（road_dataset_metadata.road_dataset_id / source_osm_sha256）。
     * 任一字段非法（含 62 位源哈希）返回 null，由调用方回退旧注释/按边集计算。
     */
    static Metadata parseMetadata(String roadDatasetId, String sourceOsmSha256) {
        if (!isRoadDatasetId(roadDatasetId)) {
            return null;
        }
        String source = normalizeSourceOsmSha256(sourceOsmSha256);
        return source == null ? null : new Metadata(roadDatasetId, source);
    }

    /**
     * 解析 road_edge 表注释，兼容三种历史/新形态：
     * <ul>
     *   <li>{@code sports-dataset:sha256:<64hex>}：旧源哈希，提取 source，实际 ID 需由道路边另算；</li>
     *   <li>{@code sports-dataset:<opaque>}：旧 fixture 版本标签（如 workflow-fixture-v1），原样作镜像；</li>
     *   <li>{@code sports-dataset:sports-roadnet:v1:<64hex>} 或裸实际 ID：显式实际 ID。</li>
     * </ul>
     * 其它/空注释返回空结果。
     */
    static ParsedComment parseComment(String comment) {
        if (comment == null) {
            return ParsedComment.empty();
        }
        String value = comment.trim();
        if (value.isEmpty()) {
            return ParsedComment.empty();
        }
        if (isRoadDatasetId(value)) {
            return new ParsedComment(false, value, null, value);
        }
        if (!value.startsWith(LEGACY_COMMENT_PREFIX)) {
            return ParsedComment.empty();
        }
        String suffix = value.substring(LEGACY_COMMENT_PREFIX.length());
        if (suffix.startsWith(SOURCE_SHA256_PREFIX)) {
            String hex = suffix.substring(SOURCE_SHA256_PREFIX.length());
            return new ParsedComment(true, suffix, normalizeSourceOsmSha256(hex), null);
        }
        if (isRoadDatasetId(suffix)) {
            return new ParsedComment(true, suffix, null, suffix);
        }
        return new ParsedComment(true, suffix, null, null);
    }
}
