<template>
  <div v-if="segmentEfforts.length" class="mt-4">
    <div class="mb-1 text-sm font-medium">赛段匹配预览</div>
    <div
      v-for="e in segmentEfforts"
      :key="e.segmentId"
      class="flex flex-wrap items-center gap-2 border border-gray-200 rounded p-2 mb-2"
    >
      <span class="font-medium">{{ e.segmentName || `赛段 #${e.segmentId}` }}</span>
      <span class="text-gray-600">完赛耗时 {{ formatElapsed(e.elapsedSeconds) }}</span>
      <span class="text-gray-600">均速 {{ formatAvgSpeed(e.avgSpeed) }}</span>
      <a-button size="small" type="link" @click="openSegmentBoard(e)">查看历史上报</a-button>
    </div>
    <p class="text-xs text-gray-500">预览仅供参考，赛段上报已暂停。</p>
  </div>

  <a-modal v-model:open="segmentBoardOpen" :title="boardTitle" :footer="null">
    <p class="mb-2 text-xs text-gray-500">
      {{ segmentBoard.some(entry => entry.verified) ? '按赛段当前版本核验的正式成绩。' : '以下为历史上报耗时，未经核验。' }}
    </p>
    <a-spin :spinning="boardLoading">
      <a-alert v-if="boardError" type="error" :message="boardError" />
      <a-table
        v-else
        :data-source="segmentBoard"
        :columns="boardColumns"
        row-key="rank"
        size="small"
        :pagination="false"
      >
        <template #bodyCell="{ column, record }">
          <span v-if="column.key === 'elapsed'">{{ formatElapsed(record.elapsedSeconds) }}</span>
          <span v-else>{{ record[column.dataIndex] }}</span>
        </template>
      </a-table>
    </a-spin>
  </a-modal>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import {
  matchSegments,
  getSegmentLeaderboard,
  type TrackPointDTO,
  type SegmentEffortDTO,
  type SegmentLeaderboardDTO,
} from '@/api/client'

const props = defineProps<{
  recordId: number
  points: TrackPointDTO[]
}>()

// ===== 赛段预览与历史上报 =====
const segmentEfforts = ref<SegmentEffortDTO[]>([])
const segmentBoardOpen = ref(false)
const segmentBoard = ref<SegmentLeaderboardDTO[]>([])
const boardLoading = ref(false)
const boardError = ref('')
const activeSegment = ref<SegmentEffortDTO | null>(null)

const boardTitle = computed(() =>
  `${segmentBoard.value.some(entry => entry.verified) ? '赛段正式成绩' : '赛段历史上报'}${activeSegment.value?.segmentName ? '：' + activeSegment.value.segmentName : ''}`,
)

const boardColumns = [
  { title: '名次', dataIndex: 'rank', key: 'rank' },
  { title: '昵称', dataIndex: 'nickname', key: 'nickname' },
  { title: '耗时', key: 'elapsed' },
]

/** 秒 → x时x分x秒（与详情耗时口径一致） */
function formatElapsed(seconds?: number): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—'
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.round(seconds % 60)
  if (h > 0) return `${h}时${m}分${s}秒`
  if (m > 0) return `${m}分${s}秒`
  return `${s}秒`
}

/** 米每秒 → km/h（一位小数） */
function formatAvgSpeed(avgSpeed?: number): string {
  if (avgSpeed == null || avgSpeed <= 0) return '—'
  return `${(avgSpeed * 3.6).toFixed(1)} km/h`
}

function describeError(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown }
    const msg = typeof e.message === 'string' && e.message ? e.message : fallback
    return e.code ? `[${String(e.code)}] ${msg}` : msg
  }
  return fallback
}

// 仅保留最后一次匹配的结果，避免旧请求回写。
let matchSeq = 0

/** 基于当前轨迹计算预览。匹配失败时仍可查看原始轨迹。 */
async function loadSegmentEfforts() {
  const seq = ++matchSeq
  segmentEfforts.value = []
  if (!props.points.length) return
  try {
    const res = await matchSegments({ recordId: props.recordId, points: props.points })
    if (seq !== matchSeq) return
    segmentEfforts.value = res.data || []
  } catch {
    if (seq !== matchSeq) return
    segmentEfforts.value = []
  }
}

// 仅保留最后一次榜单请求的结果，避免旧请求回写。
let boardSeq = 0

/** 打开弹窗时拉取历史上报。 */
async function openSegmentBoard(e: SegmentEffortDTO) {
  activeSegment.value = e
  segmentBoardOpen.value = true
  boardLoading.value = true
  boardError.value = ''
  segmentBoard.value = []
  const seq = ++boardSeq
  try {
    const res = await getSegmentLeaderboard(e.segmentId)
    if (seq !== boardSeq) return
    segmentBoard.value = res.data || []
  } catch (err: unknown) {
    if (seq !== boardSeq) return
    boardError.value = describeError(err, '赛段榜单加载失败')
  } finally {
    if (seq === boardSeq) boardLoading.value = false
  }
}

watch(
  () => [props.recordId, props.points] as const,
  () => {
    void loadSegmentEfforts()
  },
  { immediate: true },
)
</script>
