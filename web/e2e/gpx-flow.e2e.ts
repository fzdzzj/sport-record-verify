import { readFileSync } from 'node:fs'
import { test, expect } from '@playwright/test'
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

const GPX_WITH_ELEVATION = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="synthetic-test">
  <trk><name>synthetic activity</name><trkseg>
    <trkpt lat="31.2300" lon="121.4700"><ele>0</ele><time>2024-01-01T00:00:00Z</time></trkpt>
    <trkpt lat="31.2301" lon="121.4701"><ele>10</ele><time>2024-01-01T00:00:10Z</time></trkpt>
    <trkpt lat="31.2400" lon="121.4800"><ele>20</ele><time>2024-01-01T00:00:20Z</time></trkpt>
    <trkpt lat="31.2401" lon="121.4801"></trkpt>
  </trkseg></trk>
</gpx>`

const OTHER_SYNTHETIC_GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="synthetic-test">
  <trk><name>another synthetic activity</name><trkseg>
    <trkpt lat="30.1000" lon="120.1000"><ele>5</ele><time>2024-02-02T00:00:00Z</time></trkpt>
    <trkpt lat="30.1001" lon="120.1001"><ele>6</ele><time>2024-02-02T00:00:10Z</time></trkpt>
  </trkseg></trk>
</gpx>`

async function openSubmitPage(page: import('@playwright/test').Page) {
  await page.goto('/')
  await page.locator('header').getByRole('button', { name: /提交记录/ }).click()
  await expect(page).toHaveURL(/\/record-submit/)
}

function gpxFile(name: string, content: string) {
  return { name, mimeType: 'application/gpx+xml', buffer: Buffer.from(content, 'utf8') }
}

test.describe('GPX 导入预览、幂等重试与重复定位（route-mock）', () => {
  test('导入带海拔 GPX 先展示路线摘要，并警告缺时间戳、明显断点与可见性/计榜影响', async ({ page }) => {
    const ctx = createApiCtx()
    await seedSession(page)
    await installRouteMocks(page, ctx, createStores())
    await openSubmitPage(page)

    // 普通用户无需手工管理 requestId：页面不暴露可编辑/重新生成入口
    await expect(page.locator('input[placeholder="demo-xxx"]')).toHaveCount(0)
    await expect(page.getByRole('button', { name: /重新生成/ })).toHaveCount(0)

    await page.locator('input[type=file]').setInputFiles(gpxFile('synthetic-elevation.gpx', GPX_WITH_ELEVATION))
    const preview = page.getByTestId('track-preview')
    await expect(preview.getByText('路线预览')).toBeVisible()
    await expect(preview.locator('svg polyline')).toHaveCount(1)
    await expect(preview.getByText('点数：4')).toBeVisible()
    await expect(preview.getByText('缺失时间戳：1 个')).toBeVisible()
    await expect(preview.getByText('明显断点：1 处', { exact: true })).toBeVisible()
    await expect(preview.getByText('最低 0.0 / 最高 20.0')).toBeVisible()

    await page.getByText('仅自己', { exact: true }).click()
    const warnings = preview.getByTestId('import-warnings')
    await expect(warnings.getByText(/缺失 1 个/)).toBeVisible()
    await expect(warnings.getByText(/明显断点：1 处/)).toBeVisible()
    await expect(warnings.getByText(/当前可见性「仅自己」：仅本人可查看/)).toBeVisible()
    await expect(warnings.getByText(/「好友可见」「仅自己」不入榜/)).toBeVisible()
    assertNoUnhandled(ctx)
    assertNoUnmocked(ctx)
  })

  test('网络失败后重试沿用同一 requestId，第二次成功只产生一次提交结果', async ({ page }) => {
    const ctx = createApiCtx()
    await seedSession(page)
    await installRouteMocks(page, ctx, createStores())
    let attempts = 0
    await page.route('**/record/api/records', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      const body = route.request().postDataJSON() as Record<string, unknown>
      ctx.submitBodies.push(body)
      attempts += 1
      if (attempts === 1) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ code: 9999, message: 'service unavailable' }),
        })
        return
      }
      await route.fulfill(ok({
        recordId: 9002,
        requestId: String(body.requestId || ''),
        status: 1,
        duplicated: false,
        message: '提交成功',
      }))
    })
    await openSubmitPage(page)
    const submit = page.getByRole('main').getByRole('button', { name: /提交记录/ })

    await submit.click()
    await expect(page.locator('.ant-alert-message', { hasText: 'service unavailable' })).toBeVisible()
    await expect(page.getByText(/页面会保留本次提交编号/)).toBeVisible()
    await submit.click()
    await expect(page.locator('.ant-alert-message', { hasText: '提交结果' })).toBeVisible()
    await expect(page.locator('.ant-alert').getByText('recordId: 9002')).toBeVisible()

    expect(ctx.submitBodies).toHaveLength(2)
    expect(typeof ctx.submitBodies[0].requestId).toBe('string')
    expect(ctx.submitBodies[1].requestId).toBe(ctx.submitBodies[0].requestId)
    assertNoUnhandled(ctx)
    assertNoUnmocked(ctx)
  })

  test('换文件名重导同一活动提示重复并定位原记录；不同活动用新 requestId 正常提交', async ({ page }) => {
    const ctx = createApiCtx()
    await seedSession(page)
    await installRouteMocks(page, ctx, createStores())
    let mode: 'first' | 'duplicate' | 'other' = 'first'
    await page.route('**/record/api/records', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      const body = route.request().postDataJSON() as Record<string, unknown>
      ctx.submitBodies.push(body)
      if (mode === 'first') {
        await route.fulfill(ok({ recordId: 9101, requestId: body.requestId, status: 1, duplicated: false, message: '提交成功' }))
      } else if (mode === 'duplicate') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 3004,
            message: '重复提交，返回原结果',
            data: { recordId: 9101, requestId: 'origin-id', status: 1, duplicated: true, message: '检测到相同活动记录，已定位原记录' },
          }),
        })
      } else {
        await route.fulfill(ok({ recordId: 9102, requestId: body.requestId, status: 1, duplicated: false, message: '提交成功' }))
      }
    })
    await openSubmitPage(page)
    const submit = page.getByRole('main').getByRole('button', { name: /提交记录/ })

    await page.locator('input[type=file]').setInputFiles(gpxFile('activity-original.gpx', GPX_WITH_ELEVATION))
    await expect(page.getByTestId('track-preview').getByText('点数：4')).toBeVisible()
    await submit.click()
    await expect(page.locator('.ant-alert').getByText('recordId: 9101')).toBeVisible()

    // 同一内容换文件名：导入即提示并定位原记录，无需用户手工查询
    mode = 'duplicate'
    await page.route('**/record/api/records/9101', (route) => route.fulfill(ok({
      id: 9101, userId: 100, sportType: 1, distance: 1.4, duration: 20, status: 1, visibility: 0,
    })))
    await page.route('**/record/api/records/9101/points?**', (route) => route.fulfill(okPage([
      { seq: 0, lat: 31.2300, lng: 121.4700, ts: 1704067200000, ele: 0 },
      { seq: 1, lat: 31.2301, lng: 121.4701, ts: 1704067210000, ele: 10 },
    ], 2, 1, 500)))
    await page.locator('input[type=file]').setInputFiles(gpxFile('activity-renamed.gpx', GPX_WITH_ELEVATION))
    const hint = page.getByTestId('duplicate-activity-hint')
    await expect(hint).toBeVisible()
    await expect(hint.getByText('#9101')).toBeVisible()
    await hint.getByRole('button', { name: '查看原记录' }).click()
    await expect(page).toHaveURL(/\/record-detail\?id=9101/)

    // 返回提交页，再次导入同一活动并真正提交：新 requestId 触发服务端活动指纹 3004，定位同一原记录
    await openSubmitPage(page)
    await page.locator('input[type=file]').setInputFiles(gpxFile('activity-renamed-2.gpx', GPX_WITH_ELEVATION))
    await submit.click()
    await expect(page.locator('.ant-alert-message', { hasText: '重复记录，已定位原记录' })).toBeVisible()
    await expect(page.locator('.ant-alert').getByText('recordId: 9101')).toBeVisible()
    expect(ctx.submitBodies).toHaveLength(2)
    expect(ctx.submitBodies[1].requestId).not.toBe(ctx.submitBodies[0].requestId)

    // 不同活动：清除重复提示，使用新的 requestId 正常提交
    mode = 'other'
    await page.locator('input[type=file]').setInputFiles(gpxFile('activity-other.gpx', OTHER_SYNTHETIC_GPX))
    await expect(page.getByTestId('duplicate-activity-hint')).toHaveCount(0)
    await submit.click()
    await expect(page.locator('.ant-alert').getByText('recordId: 9102')).toBeVisible()
    expect(ctx.submitBodies).toHaveLength(3)
    expect(ctx.submitBodies[2].requestId).not.toBe(ctx.submitBodies[1].requestId)
    assertNoUnhandled(ctx)
    assertNoUnmocked(ctx)
  })
})

test.describe('详情页海拔展示与 GPX 导出回读（route-mock）', () => {
  test('带海拔（含 0 米）刷新显示剖面，导出文件保留 <ele>；旧记录无海拔显示暂无数据', async ({ page }) => {
    const ctx = createApiCtx()
    await seedSession(page)
    await installRouteMocks(page, ctx, createStores())
    await page.route('**/record/api/records/9201', (route) => route.fulfill(ok({
      id: 9201, userId: 100, sportType: 1, distance: 2.4, duration: 600, status: 2, visibility: 0,
    })))
    await page.route('**/record/api/records/9201/points?**', (route) => route.fulfill(okPage([
      { seq: 0, lat: 31.2300, lng: 121.4700, ts: 1700000000000, ele: 0 },
      { seq: 1, lat: 31.2390, lng: 121.4790, ts: 1700000300000, ele: 35.5 },
      { seq: 2, lat: 31.2480, lng: 121.4880, ts: 1700000600000, ele: 12.25 },
    ], 3, 1, 500)))
    await page.goto('/record-detail?id=9201')

    await expect(page.getByText('⛰️ 海拔剖面 (Elevation Profile)')).toBeVisible()
    await expect(page.getByText('最低海拔').locator('b')).toHaveText('0 m')
    await expect(page.getByText('最高海拔').locator('b')).toHaveText('35.5 m')
    await expect(page.locator('svg[aria-label="海拔剖面示意图"]')).toBeVisible()
    await expect(page.getByText('暂无数据：该记录未包含海拔信息。')).toHaveCount(0)

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '导出 GPX' }).click(),
    ])
    const exported = readFileSync(await download.path(), 'utf8')
    expect(exported).toContain('<ele>0.0</ele>')
    expect(exported).toContain('<ele>35.5</ele>')
    expect(exported).toContain('<ele>12.3</ele>')
    expect(exported.match(/<ele>/g)?.length).toBe(3)

    // 旧记录（全部点无 ele）仍可打开并明确显示暂无数据
    await page.route('**/record/api/records/9202', (route) => route.fulfill(ok({
      id: 9202, userId: 100, sportType: 1, distance: 1.0, duration: 300, status: 2, visibility: 0,
    })))
    await page.route('**/record/api/records/9202/points?**', (route) => route.fulfill(okPage([
      { seq: 0, lat: 31.2300, lng: 121.4700, ts: 1700000000000 },
      { seq: 1, lat: 31.2390, lng: 121.4790, ts: 1700000300000 },
    ], 2, 1, 500)))
    await page.goto('/record-detail?id=9202')
    await expect(page.getByText('⛰️ 海拔剖面 (Elevation Profile)')).toBeVisible()
    await expect(page.getByText('暂无数据：该记录未包含海拔信息。')).toBeVisible()
    assertNoUnhandled(ctx)
    assertNoUnmocked(ctx)
  })
})
