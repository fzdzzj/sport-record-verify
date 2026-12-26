import type { TrackPointDTO } from '@/api/client'

/** 明显断点阈值：相邻点距离严格大于 1000m 或时间间隔严格大于 300s。 */
export const TRACK_BREAK_DISTANCE_METERS = 1000
export const TRACK_BREAK_TIME_GAP_SECONDS = 300

const EARTH_RADIUS_METERS = 6371000

export type TrackBreakReason = 'distance' | 'time'

export interface TrackBreak {
  /** 断点在后一个点：points[index] 是与前点明显断开的首个点（0 基下标）。 */
  index: number
  /** 触发原因（可同时满足距离与时间阈值）。 */
  reasons: TrackBreakReason[]
  /** 与前一点的球面距离（米）。 */
  distanceFromPrevMeters: number
  /** 与前一点的时间间隔（秒，=== (ts - prev.ts) / 1000）。 */
  timeGapSeconds: number
}

/** parseGpxDetailed（或服务端等）给出的诊断计数；缺失时间戳的 ts 已由解析器合成，必须外部传入。 */
export interface TrackDiagnosticsInput {
  missingTimeCount?: number
  invalidTimeCount?: number
}

export interface TrackAnalysisSummary {
  pointCount: number
  /** 全程 Haversine 累计里程（公里，保留 2 位）。 */
  distanceKm: number
  /** 首末点时长（秒，四舍五入；少于 2 点或倒流为 0）。 */
  durationSeconds: number
  /** 首点时间（ISO 8601 UTC），无点为 null。 */
  startTime: string | null
  /** 末点时间（ISO 8601 UTC），无点为 null。 */
  endTime: string | null
  /** 缺失 <time> 的点数（来自解析诊断，不是从合成后的 ts 推断）。 */
  missingTimeCount: number
  /** <time> 无法解析的点数（同样被合成 ts）。 */
  invalidTimeCount: number
  /** 明显断点数量（=== breaks.length）。 */
  breakCount: number
  /** 断点位置与详情，按出现顺序。 */
  breaks: TrackBreak[]
  hasElevationData: boolean
  minElevation: number | null
  maxElevation: number | null
  /** 累计爬升（米，保留 2 位）：仅相邻两点海拔都有效（非 null/有限）时按差的正值累计。 */
  elevationGain: number
  /** 累计下降（米，保留 2 位）：仅相邻两点海拔都有效时按差的负值累计。 */
  elevationLoss: number
}

function validEle(p: TrackPointDTO): number | null {
  return p.ele != null && Number.isFinite(p.ele) ? p.ele : null
}

/** 两点球面距离（米，Haversine；R=6371000，与后端推导/前端 splits 同公式同常量）。 */
function haversineMeters(a: TrackPointDTO, b: TrackPointDTO): number {
  const rad = (x: number) => (x * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(s))
}

function round2(v: number): number {
  return Math.round(v * 100) / 100
}

/**
 * 轨迹摘要（导入预览用）：点数、里程、时长、起止时间、断点诊断与海拔概况。
 *
 * <p>缺失时间戳的点的 ts 是 parseGpx 合成的，因此 missingTimeCount/invalidTimeCount
 * 必须由调用方从 parseGpxDetailed 的诊断传入（作为第二参）；本函数不会尝试从 ts 反推。</p>
 *
 * <p>海拔规则与 splits.ts/后端 getRecordSplits 同口径：0 是合法值，null 表示无数据；累计
 * 爬升/下降只累加相邻两点都有效的差值，任一端缺失则跳过该对，不做跨点桥接。</p>
 */
export function analyzeTrack(
  points: TrackPointDTO[],
  diagnostics: TrackDiagnosticsInput = {},
): TrackAnalysisSummary {
  const pointCount = points.length
  const missingTimeCount = Math.max(0, Math.floor(diagnostics.missingTimeCount ?? 0))
  const invalidTimeCount = Math.max(0, Math.floor(diagnostics.invalidTimeCount ?? 0))
  if (pointCount === 0) {
    return {
      pointCount: 0,
      distanceKm: 0,
      durationSeconds: 0,
      startTime: null,
      endTime: null,
      missingTimeCount,
      invalidTimeCount,
      breakCount: 0,
      breaks: [],
      hasElevationData: false,
      minElevation: null,
      maxElevation: null,
      elevationGain: 0,
      elevationLoss: 0,
    }
  }

  let totalMeters = 0
  const breaks: TrackBreak[] = []
  let hasElevationData = false
  let minElevation: number | null = null
  let maxElevation: number | null = null
  let elevationGain = 0
  let elevationLoss = 0

  for (let i = 0; i < pointCount; i++) {
    const ele = validEle(points[i])
    if (ele !== null) {
      hasElevationData = true
      if (minElevation === null || ele < minElevation) minElevation = ele
      if (maxElevation === null || ele > maxElevation) maxElevation = ele
    }
    if (i === 0) continue
    const prev = points[i - 1]
    const cur = points[i]
    const distanceMeters = haversineMeters(prev, cur)
    totalMeters += distanceMeters
    const timeGapSeconds = (cur.ts - prev.ts) / 1000
    const reasons: TrackBreakReason[] = []
    if (distanceMeters > TRACK_BREAK_DISTANCE_METERS) reasons.push('distance')
    if (timeGapSeconds > TRACK_BREAK_TIME_GAP_SECONDS) reasons.push('time')
    if (reasons.length > 0) {
      breaks.push({
        index: i,
        reasons,
        distanceFromPrevMeters: distanceMeters,
        timeGapSeconds,
      })
    }
    const prevEle = validEle(prev)
    const curEle = validEle(cur)
    if (prevEle === null || curEle === null) continue
    const delta = curEle - prevEle
    if (delta > 0) elevationGain += delta
    else if (delta < 0) elevationLoss -= delta
  }

  const first = points[0]
  const last = points[pointCount - 1]
  const durationSeconds = pointCount < 2 ? 0 : Math.max(0, Math.round((last.ts - first.ts) / 1000))

  return {
    pointCount,
    distanceKm: round2(totalMeters / 1000),
    durationSeconds,
    startTime: new Date(first.ts).toISOString(),
    endTime: new Date(last.ts).toISOString(),
    missingTimeCount,
    invalidTimeCount,
    breakCount: breaks.length,
    breaks,
    hasElevationData,
    minElevation,
    maxElevation,
    elevationGain: round2(elevationGain),
    elevationLoss: round2(elevationLoss),
  }
}
