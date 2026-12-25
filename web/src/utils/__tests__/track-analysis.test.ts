import { describe, expect, it } from 'vitest'
import type { TrackPointDTO } from '@/api/client'
import { parseGpxDetailed } from '@/utils/gpx'
import { TRACK_BREAK_DISTANCE_METERS, TRACK_BREAK_TIME_GAP_SECONDS, analyzeTrack } from '@/utils/track-analysis'
import { activityKey } from '@/utils/activity-key'

const BASE_TS = 1_700_000_000_000

/** 同经线（lng=0）北向偏移 meters 米后的纬度。 */
function latOffset(meters: number): number {
  return (meters / 6371000) * (180 / Math.PI)
}

function pt(seq: number, lat: number, ts: number, extra: Partial<TrackPointDTO> = {}): TrackPointDTO {
  return { seq, lat, lng: 0, ts, ...extra }
}

describe('track-analysis.ts 轨迹摘要', () => {
  it('点数/里程/时长/起止时间/缺失时间戳计数正确', () => {
    const points = [
      pt(0, 0, BASE_TS),
      pt(1, latOffset(500), BASE_TS + 100_000),
      pt(2, latOffset(1000), BASE_TS + 200_000),
    ]
    const s = analyzeTrack(points, { missingTimeCount: 2, invalidTimeCount: 1 })
    expect(s.pointCount).toBe(3)
    expect(s.distanceKm).toBe(1)
    expect(s.durationSeconds).toBe(200)
    expect(s.startTime).toBe(new Date(BASE_TS).toISOString())
    expect(s.endTime).toBe(new Date(BASE_TS + 200_000).toISOString())
    expect(s.missingTimeCount).toBe(2)
    expect(s.invalidTimeCount).toBe(1)
    expect(s.breakCount).toBe(0)
    expect(s.breaks).toEqual([])
    expect(s.hasElevationData).toBe(false)
    expect(s.minElevation).toBeNull()
    expect(s.maxElevation).toBeNull()
    expect(s.elevationGain).toBe(0)
    expect(s.elevationLoss).toBe(0)
  })

  it('空点集优雅返回零摘要（缺失时间戳计数仍来自诊断）', () => {
    const s = analyzeTrack([], { missingTimeCount: 4 })
    expect(s.pointCount).toBe(0)
    expect(s.distanceKm).toBe(0)
    expect(s.durationSeconds).toBe(0)
    expect(s.startTime).toBeNull()
    expect(s.endTime).toBeNull()
    expect(s.missingTimeCount).toBe(4)
    expect(s.hasElevationData).toBe(false)
    expect(s.breaks).toEqual([])
  })

  it('缺失时间戳由 parseGpxDetailed 传入摘要，而不是从合成 ts 反推', () => {
    const xml = `<?xml version="1.0"?><gpx><trk><trkseg>
      <trkpt lat="31.1" lon="121.1"><time>2023-11-14T22:13:20.000Z</time></trkpt>
      <trkpt lat="31.2" lon="121.2"></trkpt>
      <trkpt lat="31.3" lon="121.3"><time>bogus</time></trkpt>
    </trkseg></trk></gpx>`
    const d = parseGpxDetailed(xml)
    const s = analyzeTrack(d.points, {
      missingTimeCount: d.missingTimeCount,
      invalidTimeCount: d.invalidTimeCount,
    })
    expect(s.missingTimeCount).toBe(1)
    expect(s.invalidTimeCount).toBe(1)
    expect(s.durationSeconds).toBe(2)
  })
})

describe('track-analysis.ts 明显断点阈值', () => {
  it('时间间隔恰 300s 不算断点，超过 300s 算断点并给位置', () => {
    expect(TRACK_BREAK_TIME_GAP_SECONDS).toBe(300)
    const atBoundary = analyzeTrack([pt(0, 0, BASE_TS), pt(1, 0, BASE_TS + 300_000)])
    expect(atBoundary.breakCount).toBe(0)

    const over = analyzeTrack([pt(0, 0, BASE_TS), pt(1, 0, BASE_TS + 300_001)])
    expect(over.breakCount).toBe(1)
    expect(over.breaks).toHaveLength(1)
    expect(over.breaks[0].index).toBe(1)
    expect(over.breaks[0].reasons).toEqual(['time'])
    expect(over.breaks[0].timeGapSeconds).toBeCloseTo(300.001, 6)
  })

  it('距离超过 1000m 算断点，略低于 1000m 不算', () => {
    expect(TRACK_BREAK_DISTANCE_METERS).toBe(1000)
    const near = analyzeTrack([pt(0, 0, BASE_TS), pt(1, latOffset(999), BASE_TS + 1000)])
    expect(near.breakCount).toBe(0)

    const far = analyzeTrack([pt(0, 0, BASE_TS), pt(1, latOffset(1001), BASE_TS + 1000)])
    expect(far.breakCount).toBe(1)
    expect(far.breaks[0].index).toBe(1)
    expect(far.breaks[0].reasons).toEqual(['distance'])
    expect(far.breaks[0].distanceFromPrevMeters).toBeGreaterThan(1000)
  })

  it('距离与时间同时超限时同一断点带两个原因，且只计 1 处', () => {
    const s = analyzeTrack([pt(0, 0, BASE_TS), pt(1, latOffset(1500), BASE_TS + 400_000)])
    expect(s.breakCount).toBe(1)
    expect(s.breaks[0].reasons).toEqual(['distance', 'time'])
    expect(s.breaks[0].index).toBe(1)
  })

  it('多处断点按点下标顺序列出', () => {
    const s = analyzeTrack([
      pt(0, 0, BASE_TS),
      pt(1, latOffset(1500), BASE_TS + 1000),
      pt(2, latOffset(1500), BASE_TS + 1000 + 500_000),
      pt(3, latOffset(1500), BASE_TS + 1000 + 500_000 + 1000),
    ])
    expect(s.breakCount).toBe(2)
    expect(s.breaks.map((b) => b.index)).toEqual([1, 2])
  })
})

describe('track-analysis.ts 海拔摘要', () => {
  it('0 海拔参与最小/最大与累计；相邻点任一 ele 缺失则跳过该对', () => {
    const s = analyzeTrack([
      pt(0, 0, BASE_TS, { ele: 0 }),
      pt(1, latOffset(100), BASE_TS + 10_000, { ele: 10 }),
      pt(2, latOffset(200), BASE_TS + 20_000), // ele 缺失（undefined）
      pt(3, latOffset(300), BASE_TS + 30_000, { ele: 20 }),
    ])
    expect(s.hasElevationData).toBe(true)
    expect(s.minElevation).toBe(0)
    expect(s.maxElevation).toBe(20)
    // 0→10 计入 +10；10→缺失 与 缺失→20 两对跳过（不桥接）
    expect(s.elevationGain).toBe(10)
    expect(s.elevationLoss).toBe(0)
  })

  it('下降按差值负值累计并保留两位小数', () => {
    const s = analyzeTrack([
      pt(0, 0, BASE_TS, { ele: 10 }),
      pt(1, latOffset(100), BASE_TS + 10_000, { ele: 4.25 }),
      pt(2, latOffset(200), BASE_TS + 20_000, { ele: 4.25 }),
    ])
    expect(s.hasElevationData).toBe(true)
    expect(s.minElevation).toBe(4.25)
    expect(s.maxElevation).toBe(10)
    expect(s.elevationGain).toBe(0)
    expect(s.elevationLoss).toBe(5.75)
  })

  it('全部 ele 缺失 → hasElevationData=false、增益/下降为 0', () => {
    const s = analyzeTrack([pt(0, 0, BASE_TS), pt(1, latOffset(100), BASE_TS + 10_000)])
    expect(s.hasElevationData).toBe(false)
    expect(s.minElevation).toBeNull()
    expect(s.maxElevation).toBeNull()
    expect(s.elevationGain).toBe(0)
    expect(s.elevationLoss).toBe(0)
  })
})

describe('activity-key.ts 活动签名', () => {
  const points: TrackPointDTO[] = [
    pt(0, 31.230416, BASE_TS, { lng: 121.473701 }),
    pt(1, 31.2305, BASE_TS + 1000, { lng: 121.4738 }),
    pt(2, 31.2306, BASE_TS + 2000, { lng: 121.4739 }),
  ]

  it('忽略文件名、可见性、requestId 以及 ele/speed', () => {
    const a = activityKey(1, points, { fileName: 'morning.gpx', visibility: 0, requestId: 'req-a' })
    const b = activityKey(1, points.map((p) => ({ ...p, ele: 12.5, speed: 3.2 })), {
      fileName: 'renamed-copy.gpx',
      visibility: 2,
      requestId: 'req-b',
    })
    expect(a).toBe(b)
  })

  it('区分运动类型、坐标、时间与点序', () => {
    const base = activityKey(1, points)
    expect(activityKey(2, points)).not.toBe(base)
    expect(activityKey(1, points.map((p, i) => (i === 1 ? { ...p, lat: p.lat + 0.01 } : p)))).not.toBe(base)
    expect(activityKey(1, points.map((p, i) => (i === 1 ? { ...p, lng: p.lng + 0.01 } : p)))).not.toBe(base)
    expect(activityKey(1, points.map((p, i) => (i === 1 ? { ...p, ts: p.ts + 1000 } : p)))).not.toBe(base)
    expect(activityKey(1, points.map((p, i) => (i === 1 ? { ...p, seq: 7 } : p)))).not.toBe(base)
    expect(activityKey(1, [...points].reverse())).not.toBe(base)
  })

  it('同一活动重复计算稳定', () => {
    expect(activityKey(1, points)).toBe(activityKey(1, points))
    expect(activityKey(1, [])).toBe(activityKey(1, []))
  })
})
