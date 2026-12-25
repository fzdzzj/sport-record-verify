import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AxiosResponse } from 'axios'
import api, { getRecordSegmentResults, getSegmentLeaderboard } from '@/api/client'

let adapter: ReturnType<typeof vi.fn>

function ok(config: unknown, data: unknown): AxiosResponse {
  return {
    data,
    status: 200,
    statusText: '200',
    headers: {},
    config: config as never,
    request: {},
  } as AxiosResponse
}

beforeEach(() => {
  localStorage.clear()
  adapter = vi.fn()
  ;(api.defaults as { adapter?: unknown }).adapter = adapter
})

describe('record segment results API contract', () => {
  it('GETs the server-judged record segment view and unwraps Result data', async () => {
    const data = {
      recordId: 9001,
      recordVersion: 5,
      eligible: true,
      status: 'VERIFIED',
      pending: false,
      segments: [
        {
          segmentId: 1,
          segmentName: '世纪公园内圈 1.2km 冲刺段',
          segmentVersion: 2,
          currentSegmentVersion: 3,
          segmentLengthMeters: 1200,
          elapsedSeconds: 480,
        },
      ],
    }
    adapter.mockImplementationOnce((config: unknown) =>
      Promise.resolve(ok(config, { code: 0, message: 'ok', data })),
    )

    const result = await getRecordSegmentResults(9001)

    const config = adapter.mock.calls[0][0] as { url: string; method?: string }
    expect(config.url).toBe('/leaderboard/api/leaderboard/records/9001/segments')
    expect(config.method?.toLowerCase()).toBe('get')
    expect(result.data.status).toBe('VERIFIED')
    expect(result.data.segments[0].elapsedSeconds).toBe(480)
  })

  it('passes the selected segment version to the official board query', async () => {
    adapter.mockImplementationOnce((config: unknown) =>
      Promise.resolve(ok(config, { code: 0, message: 'ok', data: [] })),
    )

    await getSegmentLeaderboard(1, 100, 3)

    const config = adapter.mock.calls[0][0] as {
      url: string
      params?: { size?: number; version?: number }
    }
    expect(config.url).toBe('/leaderboard/api/leaderboard/segments/1')
    expect(config.params).toMatchObject({ size: 100, version: 3 })
  })
})
