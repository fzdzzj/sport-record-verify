import type { TrackPointDTO } from '@/api/client'

/**
 * 活动签名只接受的业务上下文。fileName / visibility / requestId 显式声明为可传入但不参与
 * 签名：换文件名或可见性重新导入同一活动，签名必须不变。ele/speed 同样不在签名内。
 */
export interface ActivityKeyContext {
  fileName?: string
  visibility?: number
  requestId?: string
}

const FNV_OFFSET_BASIS = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const MASK_64 = 0xffffffffffffffffn

/** 字符串 → 64 位 FNV-1a 十六进制（纯函数、同步、无外部依赖；仅用于本地重复导入提示）。 */
function fnv1a64(input: string): string {
  let hash = FNV_OFFSET_BASIS
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i))
    hash = (hash * FNV_PRIME) & MASK_64
  }
  return hash.toString(16).padStart(16, '0')
}

/**
 * 活动签名：基于 sportType 与点集的 seq/lat/lng/ts，忽略文件名、visibility、requestId、
 * ele 与 speed。用于把「上次成功提交的活动」写入 sessionStorage，再次导入同一活动时立即
 * 在预览区提示重复并定位原 recordId；最终是否重复仍以后端活动指纹（3004）为准。
 *
 * @param sportType 运动类型 code
 * @param points 轨迹点（seq 为空时用下标；坐标/时间按数字字符串规范化，31.2300 与 31.23 等价）
 * @param _context 仅用于测试/调用方显式说明「这些字段被忽略」，不参与签名
 */
export function activityKey(
  sportType: number,
  points: TrackPointDTO[],
  _context?: ActivityKeyContext,
): string {
  const lines = points.map((p, i) => {
    const seq = p.seq ?? i
    return `${seq},${String(p.lat)},${String(p.lng)},${String(p.ts)}`
  })
  const canonical = `${String(sportType)}\n${points.length}\n${lines.join('\n')}`
  return `activity-v1-${points.length}-${fnv1a64(canonical)}`
}
