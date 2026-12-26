<template>
  <div class="mt-4 border border-gray-200 rounded p-3" data-testid="record-segment-results">
    <div class="flex flex-wrap items-center gap-2 mb-2">
      <span class="text-sm font-medium">🏁 赛段成绩</span>
      <a-tag color="green">正式成绩 · 当前版本核验</a-tag>
      <span class="text-xs text-gray-500">计榜资格与核验状态以服务端为准</span>
      <a-button size="small" type="link" :loading="formalLoading" @click="loadFormal">刷新</a-button>
    </div>

    <a-spin :spinning="formalLoading">
      <a-alert v-if="formalError" type="error" show-icon :message="formalError">
        <template #action>
          <a-button size="small" @click="loadFormal">重试</a-button>
        </template>
      </a-alert>
      <template v-else-if="formal">
        <div class="mb-2 flex flex-wrap items-center gap-2 text-xs">
          <span class="text-gray-600">计榜资格：</span>
          <a-tag v-if="formal.status === 'DISABLED'">暂不适用</a-tag>
          <a-tag v-else-if="formal.eligible" color="green">符合（服务端判定）</a-tag>
          <a-tag v-else color="orange">不符合（服务端判定）</a-tag>
          <span v-if="formal.recordVersion != null" class="text-gray-400">
            记录版本 v{{ formal.recordVersion }}
          </span>
        </div>

        <a-alert
          v-if="formal.status === 'PENDING'"
          type="info"
          show-icon
          message="赛段核验处理中"
          description="当前记录版本已满足计榜资格，正式赛段成绩仍在核验中；任务完成后会显示当前版本核验成绩。"
          data-testid="segment-pending"
        />
        <a-alert
          v-else-if="formal.status === 'DISABLED'"
          type="info"
          show-icon
          message="当前环境未启用正式赛段成绩"
          description="仅可查看路线预览与历史自报，本页不展示正式赛段榜成绩。"
        />
        <a-alert
          v-else-if="formal.status === 'INELIGIBLE'"
          type="warning"
          show-icon
          :message="`暂不计榜：${formal.ineligibleMessage || '当前记录不满足赛段计榜条件。'}`"
          description="记录当前不具备正式赛段计榜资格，不会出现在赛段正式榜；改回公开且通过核验后，服务端会按现行规则重新生成。"
          data-testid="segment-ineligible"
        />
        <template v-else-if="formal.status === 'VERIFIED'">
          <div v-if="!formal.segments.length" class="text-sm text-gray-500">
            当前版本已核验，但本记录未命中任何赛段。
          </div>
          <div
            v-for="item in formal.segments"
            :key="`${item.segmentId}-${item.segmentVersion}`"
            class="flex flex-wrap items-center gap-2 border border-gray-200 rounded p-2 mb-2"
            data-testid="segment-verified-item"
          >
            <span class="font-medium">{{ item.segmentName || `赛段 #${item.segmentId}` }}</span>
            <a-tag color="green">当前版本核验成绩</a-tag>
            <span class="text-gray-700">本人核验耗时 <b>{{ formatElapsed(item.elapsedSeconds) }}</b></span>
            <span v-if="item.segmentVersion != null" class="text-gray-500 text-xs">
              赛段版本 v{{ item.segmentVersion }}
              <template v-if="item.currentSegmentVersion != null && item.currentSegmentVersion !== item.segmentVersion">
                （当前 v{{ item.currentSegmentVersion }}）
              </template>
            </span>
            <span
              v-if="item.currentSegmentVersion != null && item.segmentVersion != null && item.currentSegmentVersion !== item.segmentVersion"
              class="text-xs text-orange-500"
            >
              该成绩按活动开始时的赛段定义核验，属于历史版本榜。
            </span>
            <a-button size="small" type="link" @click="openFormalBoard(item)">
              查看 v{{ item.segmentVersion }} 正式榜
            </a-button>
          </div>
          <p class="text-xs text-gray-500">
            正式成绩来自服务端对公开且已通过记录保存轨迹的核验；按赛段版本独立排名，不包含路线预览与旧版客户端自报。
          </p>
        </template>
      </template>
    </a-spin>

    <!-- 路线预览：仅按当前轨迹即时匹配，未经核验、不计榜 -->
    <div
      v-if="showPreviewSection"
      class="mt-3 pt-3 border-t border-dashed border-gray-200"
      data-testid="segment-route-preview"
    >
      <div class="flex flex-wrap items-center gap-2 mb-2">
        <span class="text-sm font-medium">路线预览</span>
        <a-tag color="gold">未核验 · 仅供参考</a-tag>
        <span class="text-xs text-gray-500">按本次轨迹即时匹配，不计入正式榜</span>
      </div>
      <a-spin :spinning="previewLoading">
        <a-alert v-if="previewError" type="warning" show-icon :message="previewError" />
        <div v-else-if="previewAttempted && !previewEfforts.length" class="text-xs text-gray-500">
          按当前轨迹未匹配到赛段。
        </div>
        <div
          v-for="e in previewEfforts"
          :key="e.segmentId"
          class="flex flex-wrap items-center gap-2 border border-gray-100 rounded p-2 mb-2"
          data-testid="segment-preview-item"
        >
          <span class="font-medium">{{ e.segmentName || `赛段 #${e.segmentId}` }}</span>
          <span class="text-gray-600">路线匹配耗时 {{ formatElapsed(e.elapsedSeconds) }}</span>
          <span class="text-gray-600">均速 {{ formatAvgSpeed(e.avgSpeed) }}</span>
          <a-button size="small" type="link" @click="openPreviewBoard(e)">查看该赛段榜</a-button>
        </div>
      </a-spin>
    </div>
  </div>

  <a-modal v-model:open="boardOpen" :title="boardTitle" :footer="null" width="680px">
    <div class="flex flex-wrap items-center gap-2 mb-2">
      <span class="text-sm text-gray-600">赛段版本</span>
      <a-select
        :value="boardVersion"
        :options="boardVersionOptions"
        :loading="boardVersionsLoading"
        style="width: 160px"
        aria-label="正式榜赛段版本"
        @change="onBoardVersionChange"
      />
      <a-tag v-if="boardLegacy" color="orange">历史自报 · 未经核验</a-tag>
      <a-tag v-else-if="hasVerifiedEntry" color="green">当前版本核验的正式成绩</a-tag>
    </div>
    <p v-if="boardLegacy" class="text-xs text-orange-600 mb-2" data-testid="legacy-board-notice">
      以下为历史上报耗时（旧版客户端自报），未经当前版本核验，不计入正式榜。
    </p>
    <p v-else-if="hasVerifiedEntry" class="text-xs text-gray-500 mb-2">
      以下为服务端按所选赛段版本核验的正式成绩；切换版本会查询对应版本的榜单。
    </p>
    <a-alert
      v-if="formal && formal.eligible === false && boardOpen"
      type="info"
      show-icon
      class="mb-2"
      message="当前记录不具备计榜资格，因此不会出现在正式榜中。"
    />
    <a-spin :spinning="boardLoading">
      <a-alert v-if="boardError" type="error" :message="boardError" />
      <template v-else>
        <div v-if="!boardLoading && !board.length" class="text-sm text-gray-500 py-4 text-center">
          该版本暂无榜单成绩。
        </div>
        <table
          v-else-if="board.length"
          class="w-full text-sm border-collapse"
          data-testid="segment-board-table"
        >
          <thead>
            <tr class="border-b border-gray-200 text-left text-gray-600">
              <th class="py-1 pr-2">名次</th>
              <th class="py-1 pr-2">昵称</th>
              <th class="py-1 pr-2">耗时</th>
              <th class="py-1">来源</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="entry in board"
              :key="`${entry.rank}-${entry.userId}-${entry.recordId ?? 0}`"
              class="border-b border-gray-100"
              :class="{ 'bg-blue-50': isSelf(entry) }"
              data-testid="segment-board-row"
            >
              <td class="py-1 pr-2">{{ entry.rank }}</td>
              <td class="py-1 pr-2">
                {{ entry.nickname }}
                <a-tag v-if="isSelf(entry)" color="blue">本人</a-tag>
              </td>
              <td class="py-1 pr-2">{{ formatElapsed(entry.elapsedSeconds) }}</td>
              <td class="py-1">
                <a-tag v-if="entry.verified === true" color="green">核验成绩</a-tag>
                <a-tag v-else color="orange">历史自报</a-tag>
              </td>
            </tr>
          </tbody>
        </table>
      </template>
    </a-spin>
    <p v-if="boardVersion != null" class="mt-2 text-xs text-gray-400">当前榜单版本 v{{ boardVersion }}</p>
  </a-modal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  getRecordSegmentResults,
  matchSegments,
  getSegmentVersions,
  getSegmentLeaderboard,
  type TrackPointDTO,
  type RecordSegmentResultsDTO,
  type RecordSegmentResultItemDTO,
  type SegmentEffortDTO,
  type SegmentLeaderboardDTO,
} from '@/api/client'

const props = withDefaults(
  defineProps<{
    recordId: number | string
    points?: TrackPointDTO[]
    /**
     * 可选刷新键。父页在可见性或记录状态原地变化后改变该值即可重新读取服务端结论；
     * 不必重载整页，也不必向组件传 userId 或自行判断资格。
     */
    refreshKey?: string | number | boolean | object | null
  }>(),
  { points: () => [] },
)

function describeError(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown }
    const msg = typeof e.message === 'string' && e.message ? e.message : fallback
    return e.code ? `[${String(e.code)}] ${msg}` : msg
  }
  return fallback
}

function formatElapsed(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—'
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.round(seconds % 60)
  if (h > 0) return `${h}时${m}分${s}秒`
  if (m > 0) return `${m}分${s}秒`
  return `${s}秒`
}

function formatAvgSpeed(avgSpeed?: number): string {
  if (avgSpeed == null || avgSpeed <= 0) return '—'
  return `${(avgSpeed * 3.6).toFixed(1)} km/h`
}

// ===== 当前版本正式成绩（服务端判定） =====
const formal = ref<RecordSegmentResultsDTO | null>(null)
const formalLoading = ref(false)
const formalError = ref('')
let formalSeq = 0

async function loadFormal() {
  if (!props.recordId) return
  const seq = ++formalSeq
  formalLoading.value = true
  formalError.value = ''
  try {
    const res = await getRecordSegmentResults(props.recordId)
    if (seq !== formalSeq) return
    formal.value = res.data
  } catch (err: unknown) {
    if (seq !== formalSeq) return
    formal.value = null
    formalError.value = describeError(err, '赛段成绩加载失败，请稍后重试。')
  } finally {
    if (seq === formalSeq) formalLoading.value = false
  }
}

// ===== 路线预览（即时匹配，未经核验） =====
const previewEfforts = ref<SegmentEffortDTO[]>([])
const previewLoading = ref(false)
const previewError = ref('')
const previewAttempted = ref(false)
let previewSeq = 0

const showPreviewSection = computed(() => props.points.length > 0 || previewAttempted.value)

async function loadPreview() {
  const seq = ++previewSeq
  previewEfforts.value = []
  previewError.value = ''
  previewAttempted.value = false
  if (!props.recordId || !props.points.length) {
    previewLoading.value = false
    return
  }
  previewLoading.value = true
  try {
    const res = await matchSegments({ recordId: Number(props.recordId), points: props.points })
    if (seq !== previewSeq) return
    previewEfforts.value = res.data || []
  } catch (err: unknown) {
    if (seq !== previewSeq) return
    previewError.value = describeError(err, '路线预览暂不可用。')
  } finally {
    if (seq === previewSeq) {
      previewAttempted.value = true
      previewLoading.value = false
    }
  }
}

watch(
  () => [props.recordId, props.points, props.refreshKey] as const,
  (next, prev) => {
    const recordChanged = !prev || prev[0] !== next[0]
    const refreshChanged = !prev || prev[2] !== next[2]
    if (recordChanged || refreshChanged) {
      formal.value = null
      formalError.value = ''
      void loadFormal()
    }
    void loadPreview()
  },
  { immediate: true },
)

// ===== 正式榜 / 历史自报弹窗（按赛段版本查询） =====
const boardOpen = ref(false)
const boardSegmentId = ref<number | null>(null)
const boardSegmentName = ref('')
const boardVersion = ref<number | undefined>(undefined)
const boardVersionOptions = ref<{ value: number; label: string }[]>([])
const boardVersionsLoading = ref(false)
const board = ref<SegmentLeaderboardDTO[]>([])
const boardLoading = ref(false)
const boardError = ref('')
let boardSeq = 0
let versionSeq = 0

const hasVerifiedEntry = computed(() => board.value.some((entry) => entry.verified === true))
// 只有服务端显式标记 verified=true 才视为当前版本核验的正式成绩；其余一律按历史自报标注。
const boardLegacy = computed(() => board.value.length > 0 && !hasVerifiedEntry.value)

const boardTitle = computed(() => {
  const name = boardSegmentName.value || `赛段 #${boardSegmentId.value ?? ''}`
  const kind = boardLegacy.value ? '历史自报' : '正式榜'
  return `${name} · ${kind}${boardVersion.value != null ? ` v${boardVersion.value}` : ''}`
})

function isSelf(entry: SegmentLeaderboardDTO): boolean {
  return entry.recordId != null && Number(entry.recordId) === Number(props.recordId)
}

function openFormalBoard(item: RecordSegmentResultItemDTO) {
  void showBoard(item.segmentId, item.segmentName || '', item.segmentVersion ?? undefined)
}

function openPreviewBoard(e: SegmentEffortDTO) {
  void showBoard(e.segmentId, e.segmentName || '', undefined)
}

async function showBoard(segmentId: number, segmentName: string, preferredVersion?: number) {
  boardSegmentId.value = segmentId
  boardSegmentName.value = segmentName
  boardOpen.value = true
  board.value = []
  boardError.value = ''
  boardVersionOptions.value = []
  boardVersion.value = preferredVersion
  boardLoading.value = true
  boardVersionsLoading.value = true
  const seq = ++versionSeq
  try {
    const res = await getSegmentVersions(segmentId)
    if (seq !== versionSeq) return
    const versions = Array.isArray(res.data) ? res.data.filter((v) => Number.isFinite(v)) : []
    boardVersionOptions.value = versions.map((v) => ({
      value: v,
      label: `v${v}${v === versions[0] ? '（当前）' : ''}`,
    }))
    if (preferredVersion == null || !versions.includes(preferredVersion)) {
      if (preferredVersion != null) {
        boardVersionOptions.value.unshift({
          value: preferredVersion,
          label: `v${preferredVersion}（成绩版本）`,
        })
      }
      boardVersion.value = preferredVersion ?? versions[0]
    }
  } catch {
    if (seq !== versionSeq) return
    if (preferredVersion != null) {
      boardVersionOptions.value = [{ value: preferredVersion, label: `v${preferredVersion}（成绩版本）` }]
      boardVersion.value = preferredVersion
    }
  } finally {
    if (seq === versionSeq) boardVersionsLoading.value = false
  }
  await loadBoard()
}

function onBoardVersionChange(value: number) {
  boardVersion.value = Number(value)
  void loadBoard()
}

async function loadBoard() {
  if (boardSegmentId.value == null) return
  const seq = ++boardSeq
  boardLoading.value = true
  boardError.value = ''
  try {
    const res = await getSegmentLeaderboard(boardSegmentId.value, 100, boardVersion.value)
    if (seq !== boardSeq) return
    board.value = res.data || []
  } catch (err: unknown) {
    if (seq !== boardSeq) return
    board.value = []
    boardError.value = describeError(err, '赛段榜单加载失败')
  } finally {
    if (seq === boardSeq) boardLoading.value = false
  }
}
</script>
