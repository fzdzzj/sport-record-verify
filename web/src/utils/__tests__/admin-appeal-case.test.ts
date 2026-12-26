import { describe, expect, it } from 'vitest'
import {
  RECORD_QUERY_AVAILABLE,
  RECORD_QUERY_UNAVAILABLE,
  RECORD_STATUS_APPEALING,
  RECORD_STATUS_RE_CONFIRMED,
  RECORD_STATUS_RE_PASSED,
  canReviewAppealCase,
  resolveAdminAppealCaseState,
} from '@/utils/admin-appeal-case'

describe('admin-appeal-case 三态判定', () => {
  it('待审 + 记录不可查：禁止终判', () => {
    const state = resolveAdminAppealCaseState({
      appealStatus: 0,
      recordQueryStatus: RECORD_QUERY_UNAVAILABLE,
      recordStatus: null,
    })
    expect(state).toBe('pending-record-unavailable')
    expect(canReviewAppealCase(state)).toBe(false)
  })

  it('待审 + 记录可查 + 记录 APPEALING(4)：允许终判', () => {
    const state = resolveAdminAppealCaseState({
      appealStatus: 0,
      recordQueryStatus: RECORD_QUERY_AVAILABLE,
      recordStatus: RECORD_STATUS_APPEALING,
    })
    expect(state).toBe('pending-record-available')
    expect(canReviewAppealCase(state)).toBe(true)
  })

  it('待审 + 记录可查但状态已变化（非 APPEALING）：禁止终判', () => {
    for (const recordStatus of [0, 1, 2, 3, 5, 6, 7, null, undefined]) {
      const state = resolveAdminAppealCaseState({
        appealStatus: 0,
        recordQueryStatus: RECORD_QUERY_AVAILABLE,
        recordStatus,
      })
      expect(state).toBe('pending-record-status-changed')
      expect(canReviewAppealCase(state)).toBe(false)
    }
    // 最关键的真实竞态形态：申诉单仍待审，但记录已被推进到终判通过/维持拒绝。
    for (const recordStatus of [RECORD_STATUS_RE_PASSED, RECORD_STATUS_RE_CONFIRMED]) {
      expect(resolveAdminAppealCaseState({
        appealStatus: 0,
        recordQueryStatus: RECORD_QUERY_AVAILABLE,
        recordStatus,
      })).toBe('pending-record-status-changed')
    }
  })

  it('待审缺少显式查询状态（非 AVAILABLE）按不可查禁止', () => {
    for (const recordQueryStatus of [undefined, null, '', 'UNKNOWN']) {
      const state = resolveAdminAppealCaseState({
        appealStatus: 0,
        recordQueryStatus,
        recordStatus: RECORD_STATUS_APPEALING,
      })
      expect(state).toBe('pending-record-unavailable')
      expect(canReviewAppealCase(state)).toBe(false)
    }
  })

  it('已终判通过仅在记录为 RE_PASSED(5) 时 effective', () => {
    expect(resolveAdminAppealCaseState({
      appealStatus: 1,
      recordQueryStatus: RECORD_QUERY_AVAILABLE,
      recordStatus: RECORD_STATUS_RE_PASSED,
    })).toBe('final-effective')
    expect(resolveAdminAppealCaseState({
      appealStatus: 1,
      recordQueryStatus: RECORD_QUERY_AVAILABLE,
      recordStatus: RECORD_STATUS_RE_CONFIRMED,
    })).toBe('final-not-effective')
    expect(resolveAdminAppealCaseState({
      appealStatus: 1,
      recordQueryStatus: RECORD_QUERY_AVAILABLE,
      recordStatus: 3,
    })).toBe('final-not-effective')
    expect(resolveAdminAppealCaseState({
      appealStatus: 1,
      recordQueryStatus: RECORD_QUERY_AVAILABLE,
      recordStatus: 2,
    })).toBe('final-not-effective')
  })

  it('已终判拒绝仅在记录为 RE_CONFIRMED(6) 时 effective', () => {
    expect(resolveAdminAppealCaseState({
      appealStatus: 2,
      recordQueryStatus: RECORD_QUERY_AVAILABLE,
      recordStatus: RECORD_STATUS_RE_CONFIRMED,
    })).toBe('final-effective')
    expect(resolveAdminAppealCaseState({
      appealStatus: 2,
      recordQueryStatus: RECORD_QUERY_AVAILABLE,
      recordStatus: RECORD_STATUS_RE_PASSED,
    })).toBe('final-not-effective')
    expect(resolveAdminAppealCaseState({
      appealStatus: 2,
      recordQueryStatus: RECORD_QUERY_AVAILABLE,
      recordStatus: 3,
    })).toBe('final-not-effective')
  })

  it('record.status=4 表示终判已保存但仍在同步中', () => {
    expect(resolveAdminAppealCaseState({
      appealStatus: 1,
      recordQueryStatus: RECORD_QUERY_AVAILABLE,
      recordStatus: 4,
    })).toBe('final-syncing')
    expect(resolveAdminAppealCaseState({
      appealStatus: 2,
      recordQueryStatus: RECORD_QUERY_AVAILABLE,
      recordStatus: RECORD_STATUS_APPEALING,
    })).toBe('final-syncing')
  })

  it('已终判记录不可查时不得 effective（即使残留终态字段也以显式查询状态为准）', () => {
    for (const appealStatus of [1, 2]) {
      for (const recordStatus of [null, undefined, 4, 5, 6]) {
        const state = resolveAdminAppealCaseState({
          appealStatus,
          recordQueryStatus: RECORD_QUERY_UNAVAILABLE,
          recordStatus,
        })
        expect(state).toBe('final-record-unavailable')
        expect(state).not.toBe('final-effective')
      }
    }
  })

  it('已终判但查询状态缺失或记录状态缺失时不得 effective', () => {
    expect(resolveAdminAppealCaseState({
      appealStatus: 1,
      recordQueryStatus: undefined,
      recordStatus: RECORD_STATUS_RE_PASSED,
    })).toBe('final-record-unavailable')
    expect(resolveAdminAppealCaseState({
      appealStatus: 1,
      recordQueryStatus: RECORD_QUERY_AVAILABLE,
      recordStatus: null,
    })).toBe('final-not-effective')
  })
})
