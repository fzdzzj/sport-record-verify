import { describe, expect, it } from 'vitest'
import {
  appealStatusLabel,
  buildRecordFlow,
  businessReasonNote,
  contributionStateLabel,
  resolveBusinessReasonLabel,
  verdictLabel,
} from '@/utils/record-flow'

describe('record-flow', () => {
  it('explains a rejected record with no appeal yet', () => {
    const steps = buildRecordFlow({ verdict: 2, initialVerdict: 2, appealStatus: null })
    expect(steps.map((step) => step.title)).toEqual(['提交', '判定', '申诉', '终判', '入榜 / 撤榜'])
    expect(steps[1].status).toBe('error')
    expect(steps[1].description).toContain('未通过')
    expect(steps[2].description).toContain('提交申诉')
    expect(steps[4].status).toBe('wait')
  })

  it('tracks a pending appeal and then a successful override', () => {
    const pending = buildRecordFlow({ verdict: 2, initialVerdict: 2, appealStatus: 0 })
    expect(pending[3].status).toBe('process')
    expect(pending[3].description).toBe('等待管理员复核')

    const passed = buildRecordFlow({
      verdict: 1,
      initialVerdict: 2,
      appealStatus: 1,
      contributionState: 'PENDING_CREDIT',
    })
    expect(passed[1].description).toContain('改判通过')
    expect(passed[3].description).toContain('申诉成立')
    expect(passed[4].description).toContain('待计入')
  })

  it('shows credited and withdrawn contribution states separately', () => {
    expect(buildRecordFlow({ verdict: 1, appealStatus: null, contributionState: 'CREDITED' })[4].status)
      .toBe('finish')
    expect(buildRecordFlow({ verdict: 1, appealStatus: null, contributionState: 'WITHDRAWN' })[4].description)
      .toContain('已撤回')
    expect(buildRecordFlow({ verdict: 1, appealStatus: null, contributionState: 'INELIGIBLE' })[4].description)
      .toContain('不符合计榜条件')
    expect(buildRecordFlow({ verdict: 1, appealStatus: null, contributionState: 'UNAVAILABLE' })[4].description)
      .toContain('暂不可查')
  })

  it('keeps an initial coverage limitation visible next to a passed verdict', () => {
    const steps = buildRecordFlow({
      verdict: 1,
      initialVerdict: 1,
      appealStatus: null,
      contributionState: 'PENDING_CREDIT',
      businessReasonCode: 'MAP_COVERAGE_INSUFFICIENT',
      businessReasonLabel: '地图覆盖不足',
    })
    expect(steps[1].status).toBe('finish')
    expect(steps[1].description).toContain('通过')
    expect(steps[1].description).toContain('地图覆盖不足')
    expect(steps[1].description).toContain('未取得 R5 路网结论')
    expect(businessReasonNote('MATCHING_SERVICE_UNAVAILABLE')).toContain('可以与判定通过并存')
    expect(resolveBusinessReasonLabel('RULE_HIT', null)).toBe('规则确实命中')
  })

  it('shows syncing after a final appeal decision while the record status is still pending', () => {
    const steps = buildRecordFlow({
      verdict: 1,
      initialVerdict: 2,
      appealStatus: 1,
      contributionState: 'SYNCING',
      businessReasonCode: 'RULE_HIT',
    })
    expect(steps[3].status).toBe('finish')
    expect(steps[4].status).toBe('process')
    expect(steps[4].description).toContain('同步中')
    expect(contributionStateLabel('SYNCING')).toBe('同步中')
  })

  it('keeps unknown information in a waiting state rather than guessing', () => {
    const steps = buildRecordFlow({})
    expect(steps[1].status).toBe('wait')
    expect(steps[3].status).toBe('wait')
    expect(steps[4].status).toBe('wait')
  })

  it('exposes readable labels for raw backend codes', () => {
    expect(verdictLabel(0)).toBe('校验中')
    expect(verdictLabel(2)).toBe('未通过')
    expect(appealStatusLabel(1)).toBe('改判通过')
    expect(appealStatusLabel(null)).toBe('未申诉')
    expect(contributionStateLabel('PENDING_CREDIT')).toBe('待计入')
    expect(contributionStateLabel('CREDITED')).toBe('已计入')
    expect(contributionStateLabel('WITHDRAWN')).toBe('已撤回')
  })
})
