package com.sportverify.api.mapmatch.dto;

import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.io.Serializable;

/**
 * 匹配结果（mapmatch-api 契约）。
 *
 * <p>指标定义（规范「匹配接口返回」）：</p>
 * <ul>
 *   <li>matchedRatio：吸附成功比例 = 垂距 ≤ 吸附阈值（默认 25m）的点数 / 采样点数；</li>
 *   <li>offRoadRatio：离路比例 = 垂距 &gt; 吸附阈值的点数 / 采样点数（R5 判定主指标）；</li>
 *   <li>avgOffRoadDistance：全部采样点到最近道路边的垂距均值（米）；</li>
 *   <li>maxOffRoadDistance：最大垂距（米），无候选边时按查询半径封顶（默认 300m）。</li>
 * </ul>
 */
@Data
@NoArgsConstructor
@AllArgsConstructor
public class MapMatchResultDTO implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 吸附成功比例 0-1 */
    private double matchedRatio;

    /** 离路比例 0-1（R5 判定主指标） */
    private double offRoadRatio;

    /** 点到最近道路边垂距均值（米） */
    private double avgOffRoadDistance;

    /** 点到最近道路边最大垂距（米） */
    private double maxOffRoadDistance;

    /** 实际参与匹配的采样点数（超长轨迹抽稀后的值） */
    private int sampledPoints;

    /** 请求原始点数 */
    private int totalPoints;

    private Integer samplesWithNearbyRoad;

    /**
     * 旧字段（兼容镜像）：新导入时为实际 {@link #roadDatasetId}；
     * 旧库/旧 fixture 的旧表注释下原样保留历史后缀（例如旧库的 {@code sha256:<hex>} 或
     * {@code workflow-fixture-v1}）。它不等于实际路网 ID 或源 SHA，新代码不得用它作身份键。
     */
    private String roadDatasetVersion;

    /**
     * 实际参与匹配的路网边集 ID：{@code sports-roadnet:v1:<64hex>}，来自
     * road_dataset_metadata.road_dataset_id；旧库仅旧表注释时由当前 road_edge 边集按规范算出。
     */
    private String roadDatasetId;

    /**
     * 原始 OSM XML 文件字节的 SHA-256（裸 64 位小写十六进制，不带 sha256: 前缀）；
     * 来自 road_dataset_metadata.source_osm_sha256 或旧表注释，仅作溯源，不参与匹配。
     */
    private String sourceOsmSha256;

    /** 兼容旧 8 参构造（8 参调用方无需改动）；新字段默认为 null。 */
    public MapMatchResultDTO(double matchedRatio, double offRoadRatio, double avgOffRoadDistance,
                             double maxOffRoadDistance, int sampledPoints, int totalPoints,
                             Integer samplesWithNearbyRoad, String roadDatasetVersion) {
        this(matchedRatio, offRoadRatio, avgOffRoadDistance, maxOffRoadDistance, sampledPoints, totalPoints,
                samplesWithNearbyRoad, roadDatasetVersion, null, null);
    }

    public MapMatchResultDTO(double matchedRatio, double offRoadRatio, double avgOffRoadDistance,
                             double maxOffRoadDistance, int sampledPoints, int totalPoints) {
        this(matchedRatio, offRoadRatio, avgOffRoadDistance, maxOffRoadDistance, sampledPoints, totalPoints, null, null);
    }
}
