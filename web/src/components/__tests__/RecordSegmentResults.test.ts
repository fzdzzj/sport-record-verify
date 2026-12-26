import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type Ref } from 'vue'
import RecordSegmentResults from '@/components/RecordSegmentResults.vue'
import * as client from '@/api/client'

vi.mock('@/api/client', () => ({
  getRecordSegmentResults: vi.fn(),
  matchSegments: vi.fn(),
  getSegmentVersions: vi.fn(),
  getSegmentLeaderboard: vi.fn(),
}))

const getRecordSegmentResults = vi.mocked(client.getRecordSegmentResults)
const matchSegments = vi.mocked(client.matchSegments)
const getSegmentVersions = vi.mocked(client.getSegmentVersions)
const getSegmentLeaderboard = vi.mocked(client.getSegmentLeaderboard)

function ok<T>(data: T) {
  return Promise.resolve({ code: 0, message: 'ok', data } as never)
}

function formal(overrides: Record<string, unknown> = {}) {
  return {
    recordId: 9001,
    recordVersion: 5,
    eligible: true,
    ineligibleReason: null,
    ineligibleMessage: null,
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
    ...overrides,
  }
}

const PREVIEW = {
  segmentId: 1,
  segmentName: '世纪公园内圈 1.2km 冲刺段',
  recordId: 9001,
  userId: 100,
  elapsedSeconds: 470,
  avgSpeed: 2.55,
}

const POINTS = [
  { seq: 0, lat: 31.2453, lng: 121.4576, ts: 1700000000000 },
  { seq: 1, lat: 31.244, lng: 121.458, ts: 1700000015000 },
]

// 轻量组件替身：只保留本组件依赖的插槽/点击/选择行为，便于在 happy-dom 中驱动真实交互。
const AButton = defineComponent({
  inheritAttrs: true,
  setup(_, { slots, attrs }) {
    return () => h('button', { ...attrs, type: 'button' }, slots.default?.())
  },
})
const ATag = defineComponent({
  inheritAttrs: true,
  setup(_, { slots, attrs }) {
    return () => h('span', { ...attrs, 'data-tag': '1' }, slots.default?.())
  },
})
const AAlert = defineComponent({
  inheritAttrs: true,
  props: {
    message: { type: String, default: '' },
    description: { type: String, default: '' },
    type: { type: String, default: '' },
    showIcon: { type: Boolean, default: false },
  },
  setup(props, { slots, attrs }) {
    return () =>
      h('div', { ...attrs, 'data-alert': '1' }, [
        props.message ? h('div', { 'data-alert-message': '1' }, props.message) : null,
        props.description ? h('div', { 'data-alert-description': '1' }, props.description) : null,
        slots.default?.(),
        slots.action?.(),
      ])
  },
})
const ASpin = defineComponent({
  props: { spinning: { type: Boolean, default: false } },
  setup(props, { slots }) {
    return () => h('div', { 'data-spin': props.spinning ? '1' : '0' }, slots.default?.())
  },
})
const AModal = defineComponent({
  inheritAttrs: true,
  props: {
    open: { type: Boolean, default: false },
    title: { type: String, default: '' },
    footer: { type: [Object, Boolean, String], default: null },
    width: { type: String, default: '' },
  },
  emits: ['update:open'],
  setup(props, { slots, attrs }) {
    return () =>
      props.open
        ? h('div', { ...attrs, 'data-testid': 'segment-board-modal', role: 'dialog' }, [
            h('div', { 'data-modal-title': '1' }, props.title),
            slots.default?.(),
          ])
        : null
  },
})
const ASelect = defineComponent({
  inheritAttrs: true,
  props: ['value', 'options', 'loading'],
  emits: ['update:value', 'change'],
  setup(props, { attrs, emit }) {
    return () =>
      h(
        'select',
        {
          ...attrs,
          value: (props as { value?: number }).value,
          onChange: (event: Event) => {
            const value = Number((event.target as HTMLSelectElement).value)
            emit('update:value', value)
            emit('change', value)
          },
        },
        ((props as { options?: { value: number; label: string }[] }).options || []).map((option) =>
          h('option', { value: option.value }, option.label),
        ),
      )
  },
})

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve()
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function mount(recordId = 9001, points: typeof POINTS | [] = POINTS) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(RecordSegmentResults, { recordId, points })
  app.component('a-button', AButton)
  app.component('a-tag', ATag)
  app.component('a-alert', AAlert)
  app.component('a-spin', ASpin)
  app.component('a-modal', AModal)
  app.component('a-select', ASelect)
  app.mount(host)
  return { host, app }
}

function buttonByText(host: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(host.querySelectorAll('button')).find(
    (candidate) => candidate.textContent?.includes(text),
  )
  if (!button) throw new Error(`button not found: ${text}; text=${host.textContent}`)
  return button
}

beforeEach(() => {
  getRecordSegmentResults.mockReset()
  matchSegments.mockReset()
  getSegmentVersions.mockReset()
  getSegmentLeaderboard.mockReset()
  getRecordSegmentResults.mockImplementation(() => ok(formal()))
  matchSegments.mockImplementation(() => ok([PREVIEW]))
  getSegmentVersions.mockImplementation(() => ok([3, 2]))
  getSegmentLeaderboard.mockImplementation((_segmentId, _size, version) =>
    ok([
      {
        verified: true,
        segmentVersion: version,
        rank: 1,
        userId: 100,
        nickname: '演示用户',
        elapsedSeconds: version === 3 ? 460 : 480,
        recordId: 9001,
      },
      {
        verified: true,
        segmentVersion: version,
        rank: 2,
        userId: 101,
        nickname: '跑友甲',
        elapsedSeconds: 510,
        recordId: 9002,
      },
    ]),
  )
})

afterEach(() => {
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

describe('RecordSegmentResults', () => {
  it('qualified record shows current-version verified result and own row on the matching version board', async () => {
    const { host, app } = mount()
    await settle()

    expect(getRecordSegmentResults).toHaveBeenCalledWith(9001)
    expect(host.textContent).toContain('世纪公园内圈 1.2km 冲刺段')
    expect(host.textContent).toContain('当前版本核验成绩')
    expect(host.textContent).toContain('本人核验耗时 8分0秒')
    expect(host.textContent).toContain('赛段版本 v2')
    expect(host.textContent).toContain('当前 v3')
    expect(host.textContent).toContain('历史版本榜')
    expect(host.textContent).toContain('符合（服务端判定）')
    expect(host.querySelectorAll('[data-testid="segment-verified-item"]')).toHaveLength(1)

    buttonByText(host, '查看 v2 正式榜').click()
    await settle()

    expect(getSegmentVersions).toHaveBeenCalledWith(1)
    expect(getSegmentLeaderboard).toHaveBeenCalledWith(1, 100, 2)
    const modal = host.querySelector('[data-testid="segment-board-modal"]')!
    expect(modal.textContent).toContain('当前版本核验的正式成绩')
    expect(modal.textContent).toContain('当前榜单版本 v2')
    expect(modal.textContent).toContain('本人')
    expect(modal.textContent).toContain('8分0秒')

    const select = modal.querySelector('select') as HTMLSelectElement
    select.value = '3'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await settle()

    expect(getSegmentLeaderboard).toHaveBeenLastCalledWith(1, 100, 3)
    expect(modal.textContent).toContain('当前榜单版本 v3')
    expect(modal.textContent).toContain('7分40秒')
    app.unmount()
  })

  it('pending record shows in-progress state while route preview remains clearly unverified', async () => {
    getRecordSegmentResults.mockImplementation(() =>
      ok(formal({ status: 'PENDING', pending: true, segments: [] })),
    )
    const { host, app } = mount()
    await settle()

    expect(host.querySelector('[data-testid="segment-pending"]')?.textContent).toContain('赛段核验处理中')
    expect(host.textContent).toContain('正式赛段成绩仍在核验中')
    expect(host.querySelectorAll('[data-testid="segment-verified-item"]')).toHaveLength(0)

    const preview = host.querySelector('[data-testid="segment-route-preview"]')!
    expect(preview.textContent).toContain('路线预览')
    expect(preview.textContent).toContain('未核验 · 仅供参考')
    expect(preview.textContent).toContain('不计入正式榜')
    expect(preview.textContent).toContain('路线匹配耗时 7分50秒')
    app.unmount()
  })

  it('ineligible (private) record shows server eligibility verdict and no verified item', async () => {
    getRecordSegmentResults.mockImplementation(() =>
      ok(
        formal({
          status: 'INELIGIBLE',
          eligible: false,
          ineligibleReason: 'NOT_PUBLIC',
          ineligibleMessage: '仅自己可见的记录不参与赛段正式榜。',
          segments: [],
        }),
      ),
    )
    const { host, app } = mount()
    await settle()

    expect(host.textContent).toContain('不符合（服务端判定）')
    expect(host.querySelector('[data-testid="segment-ineligible"]')?.textContent).toContain(
      '暂不计榜：仅自己可见的记录不参与赛段正式榜。',
    )
    expect(host.querySelectorAll('[data-testid="segment-verified-item"]')).toHaveLength(0)
    app.unmount()
  })

  it('legacy self-reported board rows are labelled as unverified history, never as formal results', async () => {
    getSegmentLeaderboard.mockImplementation(() =>
      ok([
        {
          verified: false,
          rank: 1,
          userId: 100,
          nickname: '演示用户',
          elapsedSeconds: 480,
          recordId: 0,
        },
        {
          verified: false,
          rank: 2,
          userId: 101,
          nickname: '跑友甲',
          elapsedSeconds: 510,
          recordId: 0,
        },
      ]),
    )
    const { host, app } = mount()
    await settle()

    buttonByText(host, '查看该赛段榜').click()
    await settle()

    const modal = host.querySelector('[data-testid="segment-board-modal"]')!
    expect(modal.querySelector('[data-testid="legacy-board-notice"]')?.textContent).toContain(
      '历史上报耗时（旧版客户端自报），未经当前版本核验，不计入正式榜。',
    )
    expect(modal.textContent).toContain('历史自报 · 未经核验')
    expect(modal.textContent).toContain('历史自报')
    expect(modal.textContent).not.toContain('当前版本核验的正式成绩')
    expect(modal.textContent).not.toContain('本人')
    app.unmount()
  })

  it('formal load failure is explicit and route preview still renders', async () => {
    getRecordSegmentResults.mockRejectedValue({ code: 500, message: '赛段成绩服务暂不可用' })
    const { host, app } = mount()
    await settle()

    expect(host.textContent).toContain('[500] 赛段成绩服务暂不可用')
    expect(host.querySelector('[data-testid="segment-route-preview"]')).not.toBeNull()
    expect(host.textContent).toContain('未核验 · 仅供参考')
    app.unmount()
  })

  it('changing recordId reloads both server results and route preview', async () => {
    const { host, app } = mount(9001)
    await settle()
    expect(getRecordSegmentResults).toHaveBeenCalledWith(9001)

    app.unmount()
    const second = mount(9002)
    await settle()
    expect(getRecordSegmentResults).toHaveBeenCalledWith(9002)
    expect(matchSegments).toHaveBeenLastCalledWith(expect.objectContaining({ recordId: 9002 }))
    second.app.unmount()
    void host
  })

  it('refreshKey change reloads the server verdict so visibility/reclassification updates without a full page reload', async () => {
    let refreshKey!: Ref<number>
    const Wrapper = defineComponent({
      setup() {
        refreshKey = ref(0)
        return () =>
          h(RecordSegmentResults, {
            recordId: 9001,
            points: POINTS,
            refreshKey: refreshKey.value,
          })
      },
    })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(Wrapper)
    app.component('a-button', AButton)
    app.component('a-tag', ATag)
    app.component('a-alert', AAlert)
    app.component('a-spin', ASpin)
    app.component('a-modal', AModal)
    app.component('a-select', ASelect)
    app.mount(host)
    await settle()
    expect(getRecordSegmentResults).toHaveBeenCalledTimes(1)

    refreshKey.value = 1
    await settle()
    expect(getRecordSegmentResults).toHaveBeenCalledTimes(2)
    app.unmount()
  })
})
