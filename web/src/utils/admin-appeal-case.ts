/**
 * 管理员申诉案件三态判定（纯函数，供页面与单测共用）。
 *
 * 记录查询状态必须来自 API 的显式 recordQueryStatus，不能用 record 是否为空猜测；
 * 仅当显式查询成功且记录处于与终判结论对应的终态时才视为“终判已生效”。
 * 待审案件只有在记录可查且仍为 APPEALING(4) 时才允许终判；记录可查但状态已变化
 * （例如并发流程已推进到 RE_PASSED/RE_CONFIRMED）必须单独识别并禁止终判操作。
 */
export const RECORD_QUERY_AVAILABLE = 'AVAILABLE' as const
export const RECORD_QUERY_UNAVAILABLE = 'UNAVAILABLE' as const

export const RECORD_STATUS_APPEALING = 4
export const RECORD_STATUS_RE_PASSED = 5
export const RECORD_STATUS_RE_CONFIRMED = 6

export type RecordQueryStatus = typeof RECORD_QUERY_AVAILABLE | typeof RECORD_QUERY_UNAVAILABLE

export type AdminAppealCaseState =
  | 'pending-record-available'
  | 'pending-record-unavailable'
  | 'pending-record-status-changed'
  | 'final-record-unavailable'
  | 'final-syncing'
  | 'final-effective'
  | 'final-not-effective'
  | 'unknown'

export interface AdminAppealCaseInput {
  appealStatus?: number | null
  recordQueryStatus?: string | null
  recordStatus?: number | null
}

/** AppealStatus(RE_PASSED=1/RE_CONFIRMED=2) 对应的记录终态。 */
const FINAL_RECORD_STATUS_BY_APPEAL: Record<number, number> = {
  1: RECORD_STATUS_RE_PASSED,
  2: RECORD_STATUS_RE_CONFIRMED,
}

export function resolveAdminAppealCaseState(input: AdminAppealCaseInput): AdminAppealCaseState {
  const { appealStatus, recordQueryStatus, recordStatus } = input
  if (appealStatus === 0) {
    if (recordQueryStatus !== RECORD_QUERY_AVAILABLE) {
      return 'pending-record-unavailable'
    }
    return recordStatus === RECORD_STATUS_APPEALING
      ? 'pending-record-available'
      : 'pending-record-status-changed'
  }
  if (appealStatus === 1 || appealStatus === 2) {
    if (recordQueryStatus !== RECORD_QUERY_AVAILABLE) {
      return 'final-record-unavailable'
    }
    if (recordStatus === RECORD_STATUS_APPEALING) {
      return 'final-syncing'
    }
    if (recordStatus != null && recordStatus === FINAL_RECORD_STATUS_BY_APPEAL[appealStatus]) {
      return 'final-effective'
    }
    return 'final-not-effective'
  }
  return 'unknown'
}

/** 仅待审、记录摘要可查且记录仍为 APPEALING(4) 时允许终判操作；后端仍保留记录状态强校验。 */
export function canReviewAppealCase(state: AdminAppealCaseState): boolean {
  return state === 'pending-record-available'
}
