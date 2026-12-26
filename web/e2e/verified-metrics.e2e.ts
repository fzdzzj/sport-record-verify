import { expect, test } from '@playwright/test'
import {
  assertNoUnhandled,
  assertNoUnmocked,
  createApiCtx,
  createStores,
  installRouteMocks,
  ok,
  okPage,
  seedSession,
} from './helpers'

test('周报和分享长图展示个人运动指标', async ({ page }) => {
  const ctx = createApiCtx()
  await seedSession(page)
  await installRouteMocks(page, ctx, createStores())
  await page.goto('/')

  const digest = page.locator('.ant-card', { hasText: '每周运动小结' }).first()
  await expect(digest.getByText('18.45', { exact: true })).toBeVisible()
  await expect(digest.getByText('活跃 3 / 7 天')).toBeVisible()
  await expect(digest.getByText(/击败|15\.2%/)).toHaveCount(0)

  await digest.getByRole('button', { name: '查看分享长图' }).click()
  const poster = page.getByRole('dialog')
  await expect(poster.getByText('通过记录里程 (km)')).toBeVisible()
  await expect(poster.getByText('估算消耗')).toBeVisible()
  await expect(poster.getByText(/击败|15\.2%/)).toHaveCount(0)
  assertNoUnhandled(ctx)
  assertNoUnmocked(ctx)
})

test('详情赛段区只挂正式结果组件，旧预览与弹窗已清理，历史自报仍明确标注', async ({ page }) => {
  const ctx = createApiCtx()
  await seedSession(page)
  await installRouteMocks(page, ctx, createStores())
  let verifiedDistanceKm: number | null = 0
  await page.route('**/leaderboard/api/leaderboard/records/9001/segments', (route) => {
    if (verifiedDistanceKm === 0) {
      return route.fulfill(ok({
        recordId: 9001,
        recordVersion: 1,
        eligible: false,
        ineligibleReason: 'NO_VERIFIED_DISTANCE',
        ineligibleMessage: '核定里程为 0 或缺失，不满足赛段计榜条件。',
        status: 'INELIGIBLE',
        pending: false,
        segments: [],
      }))
    }
    return route.fulfill(ok({
      recordId: 9001,
      recordVersion: 1,
      eligible: true,
      ineligibleReason: null,
      ineligibleMessage: null,
      status: 'VERIFIED',
      pending: false,
      segments: [{
        segmentId: 1,
        segmentName: '世纪公园内圈 1.2km 冲刺段',
        segmentVersion: 2,
        currentSegmentVersion: 2,
        segmentLengthMeters: 1195.5,
        elapsedSeconds: 480,
      }],
    }))
  })
  await page.route('**/record/api/records/9001', (route) => route.fulfill(ok({
    id: 9001, userId: 100, sportType: 1, distance: 3.5, verifiedDistanceKm, status: 2, visibility: 0,
  })))
  await page.route('**/record/api/records/9001/points?**', (route) =>
    route.fulfill(okPage([
      { seq: 0, lat: 31.2453, lng: 121.4576, ts: 1700000000000 },
      { seq: 1, lat: 31.244, lng: 121.458, ts: 1700000015000 },
    ], 2, 1, 500)),
  )
  await page.goto('/record-detail?id=9001')

  await expect(page.getByText('核定里程', { exact: true })).toBeVisible()
  await expect(page.getByText('0.00 km', { exact: true })).toBeVisible()
  await expect(page.getByText('申报里程', { exact: true })).toBeVisible()
  await expect(page.getByText('3.50 km', { exact: true }).first()).toBeVisible()
  await expect(page.getByTestId('record-segment-results')).toBeVisible()
  await expect(page.getByText('赛段匹配预览')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '查看历史上报' })).toHaveCount(0)
  await expect(page.getByText('暂不计榜：核定里程为 0 或缺失，不满足赛段计榜条件。')).toBeVisible()
  await expect(page.getByTestId('segment-route-preview')).toBeVisible()
  await page.getByRole('button', { name: '查看该赛段榜' }).click()
  const board = page.getByRole('dialog')
  await expect(board.getByText('以下为历史上报耗时（旧版客户端自报），未经当前版本核验，不计入正式榜。')).toBeVisible()
  await expect(board.getByText('8分0秒')).toBeVisible()
  await expect(board.getByRole('columnheader', { name: '配速' })).toHaveCount(0)
  expect(ctx.apiRequests).toContain('GET /leaderboard/api/leaderboard/records/9001/segments')
  expect(ctx.apiRequests).toContain('POST /mapmatch/segments/match')
  expect(ctx.apiRequests).toContain('GET /mapmatch/segments/1/versions')
  expect(ctx.apiRequests).toContain('GET /leaderboard/api/leaderboard/segments/1')
  expect(ctx.apiRequests.some((request) => /\/segments\/\d+\/effort$/.test(request))).toBe(false)

  verifiedDistanceKm = null
  await page.reload()
  await expect(page.getByText('暂无核定值')).toBeVisible()
  await expect(page.getByTestId('record-segment-results').getByText('当前版本核验成绩')).toBeVisible()
  await expect(page.getByText('赛段匹配预览')).toHaveCount(0)
  assertNoUnhandled(ctx)
  assertNoUnmocked(ctx)
})
