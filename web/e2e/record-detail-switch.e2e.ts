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

const POINTS_A = [
  { seq: 0, lat: 31.2453, lng: 121.4576, ts: 1700000000000 },
  { seq: 1, lat: 31.244, lng: 121.458, ts: 1700000015000 },
]
const POINTS_B = [
  { seq: 0, lat: 31.2253, lng: 121.4376, ts: 1700000100000 },
  { seq: 1, lat: 31.224, lng: 121.438, ts: 1700000115000 },
  { seq: 2, lat: 31.223, lng: 121.439, ts: 1700000130000 },
]

test('快速切换记录后丢弃迟到的点列，切到无权记录时不保留上一条记录或正式成绩', async ({ page }) => {
  const ctx = createApiCtx()
  await seedSession(page)
  await installRouteMocks(page, ctx, createStores())

  let releaseA!: () => void
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve
  })
  let pointsASeen = false
  await page.route(/\/record\/api\/records\/9001\/points(?:\?.*)?$/, async (route) => {
    pointsASeen = true
    await gateA
    await route.fulfill(okPage(POINTS_A, POINTS_A.length, 1, 500))
  })
  await page.route(/\/record\/api\/records\/9002\/points(?:\?.*)?$/, (route) =>
    route.fulfill(okPage(POINTS_B, POINTS_B.length, 1, 500)),
  )
  await page.route(/\/record\/api\/records\/9999\/points(?:\?.*)?$/, (route) =>
    route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ code: 1002, message: '无权查看该记录轨迹' }),
    }),
  )
  for (const [id, distance] of [[9001, 3.5], [9002, 4.2]] as const) {
    await page.route(new RegExp(`/record/api/records/${id}(?:\\?.*)?$`), (route) =>
      route.fulfill(ok({
        id, userId: 100, sportType: 1, distance, verifiedDistanceKm: distance,
        duration: 900, status: 2, visibility: 0, version: 1,
      })),
    )
  }

  await page.goto('/record-detail?id=9001')
  await expect.poll(() => pointsASeen).toBe(true)

  const input = page.locator('input[placeholder="recordId"]')
  await input.fill('9002')
  await page.getByRole('button', { name: '加载轨迹' }).click()

  const slot = page.getByTestId('record-segment-effort-slot')
  await expect(slot).toHaveAttribute('data-record-id', '9002')
  await expect(page.getByText('记录 #9002')).toBeVisible()
  await expect(page.locator('svg[aria-label="轨迹投影示意图"] circle')).toHaveCount(3)
  await expect(page.getByTestId('record-segment-results')).toBeVisible()

  // 迟到的 9001 点列不得覆盖 9002，也不得触发 9001 的切片/纠偏/赛段请求。
  releaseA()
  await page.waitForTimeout(300)
  await expect(slot).toHaveAttribute('data-record-id', '9002')
  await expect(page.locator('svg[aria-label="轨迹投影示意图"] circle')).toHaveCount(3)
  await expect(page.getByText('记录 #9001')).toHaveCount(0)
  expect(ctx.apiRequests.some((request) => request.includes('/records/9001/splits'))).toBe(false)
  expect(ctx.apiRequests.some((request) => request.includes('/records/9001/segments'))).toBe(false)

  // 切到无权记录：点列和记录身份一起清空，页面显示权限错误，不再挂接上一条的正式赛段组件。
  await input.fill('9999')
  await page.getByRole('button', { name: '加载轨迹' }).click()
  await expect(page.getByText('无权查看该记录轨迹（服务端归属校验为权威，前端不绕过、不做本地身份判断）。')).toBeVisible()
  await expect(slot).toHaveCount(0)
  await expect(page.getByTestId('record-segment-results')).toHaveCount(0)
  await expect(page.locator('svg[aria-label="轨迹投影示意图"]')).toHaveCount(0)
  expect(ctx.apiRequests.some((request) => request.includes('/records/9999/segments'))).toBe(false)
  expect(ctx.apiRequests.some((request) => request.includes('/records/9999/splits'))).toBe(false)

  assertNoUnhandled(ctx)
  assertNoUnmocked(ctx)
})
