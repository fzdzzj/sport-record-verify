<template>
  <div class="max-w-3xl mx-auto">
    <a-card title="判定结果、申诉与计榜进度" class="mb-4">
      <p class="text-gray-600 mb-4">
        输入记录编号即可查看运动判定、申诉与终判历史，以及当前榜单贡献阶段。校验中会自动刷新，不需要重复提交。
      </p>

      <div class="flex flex-wrap gap-2 mb-4">
        <a-input v-model:value="recordId" placeholder="记录编号" style="width:180px" />
        <a-button @click="loadFromSession">从当前会话加载</a-button>
        <a-button type="primary" :loading="polling" @click="startPoll">开始/刷新轮询</a-button>
        <a-button @click="stopPoll">停止轮询</a-button>
      </div>

      <RecordFlowSteps v-if="recordId && verifyResult" :steps="flowSteps" />

      <div v-if="verifyResult" class="mb-4 p-4 border border-gray-200 rounded bg-gray-50/50">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-gray-600">记录 #{{ verifyResult.recordId }}</span>
          <a-tag :color="verdictColor">{{ verdictLabel }}</a-tag>
          <span v-if="verifyResult.checkedAt" class="text-xs text-gray-500">
            判定时间 {{ formatWhen(verifyResult.checkedAt) }}
          </span>
        </div>
        <p v-if="overturned" class="mt-2 text-sm text-green-700">
          初判为“未通过”，经申诉终审已改判通过；原申诉理由与终判理由仍保留在下方。
        </p>

        <div v-if="initialBusinessReasonLabel" class="mt-3" data-testid="initial-business-reason">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-medium">初判业务原因</span>
            <a-tag :color="initialBusinessReasonTone">{{ initialBusinessReasonLabel }}</a-tag>
          </div>
          <p class="mt-1 text-xs text-gray-600">{{ initialBusinessReasonNote }}</p>
        </div>

        <div v-if="decisionReasons.length || !initialBusinessReasonLabel" class="mt-3">
          <div class="font-medium mb-1">{{ decisionReasonHeading }}</div>
          <ul v-if="decisionReasons.length" class="space-y-2">
            <li v-for="reason in decisionReasons" :key="`${reason.rule}-${reason.level}`" class="text-sm">
              <span class="font-medium">{{ reason.title }}</span>
              <span v-if="reason.occurrences > 1" class="text-xs text-gray-500">（{{ reason.occurrences }} 处）</span>
              <div class="text-gray-600">{{ reason.detail }}</div>
            </li>
          </ul>
          <p v-else-if="verifyResult.verdict === 1" class="text-sm text-green-700">
            未发现导致拒绝的判定原因。
          </p>
          <p v-else-if="verifyResult.verdict === 0" class="text-sm text-gray-500">判定完成后会显示简明原因。</p>
        </div>

        <div v-if="verifyResult.score != null" class="mt-2 text-xs text-gray-500">
          综合评分：{{ verifyResult.score }}
        </div>
      </div>

      <a-alert v-if="verifying" type="info" message="正在核验轨迹，页面每 3 秒刷新一次，请稍候。" class="mb-4" />
      <a-alert v-if="pollError" type="error" :message="pollError" class="mb-4" />

      <!-- 申诉追踪：有申诉即使已改判通过也继续展示，保留原始理由和终判理由 -->
      <a-card
        v-if="verifyResult && (verifyResult.verdict === 2 || appealExists)"
        :title="appealExists ? '申诉与终判历史' : '对判定有异议？提交申诉'"
        size="small"
        class="mb-4"
      >
        <a-steps v-if="appealExists" size="small" :current="appealTracking.step" class="mb-3">
          <a-step title="已提交申诉" :description="appealTracking.submittedDesc" />
          <a-step title="人工复核中" :description="appealTracking.reviewDesc" />
          <a-step
            title="终判结果"
            :status="appealTracking.finalStatus"
            :description="appealTracking.finalDesc"
          />
        </a-steps>

        <div v-if="appealExists" class="p-3 border border-gray-200 rounded bg-gray-50/50 text-sm">
          <div><span class="text-gray-500">申诉理由：</span>{{ appeal?.reason || '—' }}</div>
          <div v-if="appeal?.createdAt" class="text-xs text-gray-500 mt-1">
            提交时间：{{ formatWhen(appeal.createdAt) }}
          </div>
          <div v-if="appeal?.status === 0" class="mt-2 text-blue-600">
            申诉已受理，等待管理员复核；记录当前标注为“申诉中”。
          </div>
          <div v-if="finalAppealStatus" class="mt-3 p-3 border border-gray-200 rounded bg-white">
            <div class="font-medium">终判结果：{{ appealFinalLabel }}</div>
            <div v-if="appeal?.recheckResult" class="mt-1" data-testid="final-decision-reason">
              <span class="text-gray-500">终判理由：</span>{{ appeal.recheckResult }}
            </div>
            <div v-else class="mt-1 text-orange-600">终判理由暂不可查，请稍后刷新。</div>
            <div v-if="appeal?.reviewedAt" class="text-xs text-gray-500 mt-1">
              终判时间：{{ formatWhen(appeal.reviewedAt) }}
            </div>
          </div>
        </div>

        <template v-if="!appealExists && verifyResult.verdict === 2">
          <p class="text-sm text-gray-600 mb-2">请说明你认为判定有误的具体原因，提交后可在本页持续追踪。</p>
          <a-textarea
            v-model:value="appealReason"
            placeholder="申诉理由（必填，≤500字）"
            :rows="3"
            :disabled="appealTracking.disabled"
          />
          <a-button
            v-if="!appealTracking.disabled"
            type="primary"
            :loading="appealing"
            @click="onAppeal"
            class="mt-2"
            :disabled="!appealReason.trim()"
          >
            提交申诉
          </a-button>
          <div v-else class="mt-2 text-xs text-orange-500">
            该记录已有申诉或当前状态不可申诉，不能重复提交。
          </div>
        </template>

        <a-alert v-if="appealResult" type="success" class="mt-3">
          <template #message>
            <div class="flex items-center justify-between">
              <span v-if="appealResult.id">申诉已提交（编号 {{ appealResult.id }}）</span>
              <span v-else>申诉已受理，正在创建复核工单</span>
              <span class="text-xs text-gray-400">可在本页实时查看复核进度。</span>
            </div>
          </template>
        </a-alert>
        <a-alert v-if="appealError" type="error" :message="appealError" class="mt-2" />
      </a-card>

      <!-- Like section -->
      <a-card v-if="verifyResult && verifyResult.verdict === 1" title="点赞（仅通过可赞）" class="mb-4" size="small">
        <div>当前点赞：{{ likeInfo ? likeInfo.likeCount : '...' }}，你{{ likeInfo?.liked ? '已赞' : '未赞' }}</div>
        <a-button :loading="likeLoading" @click="toggleLike" class="mt-2">
          {{ likeInfo && likeInfo.liked ? '取消点赞' : '点赞' }}
        </a-button>
        <a-alert v-if="likeError" type="error" :message="likeError" class="mt-2" />
        <div class="text-xs text-gray-500 mt-1">未通过判定的记录不可点赞。</div>
      </a-card>

      <div v-if="recordId" class="mt-4 flex flex-wrap items-center gap-3">
        <router-link :to="{ path: '/record-detail', query: { id: recordId } }" class="text-blue-600 hover:underline">
          查看记录详情与榜单贡献 &rarr;
        </router-link>
        <a-button @click="goSubmit">返回提交页</a-button>
      </div>
    </a-card>

    <a-alert type="info" class="mt-2 text-xs">
      提示：校验中会自动刷新；判定完成后可在这里查看原因、追踪申诉，并前往记录详情核对榜单是否到账。
    </a-alert>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router/auto'
import RecordFlowSteps from '@/components/RecordFlowSteps.vue'
import { getVerifyResult, submitAppeal, likeRecord, unlikeRecord, getRecordLike, getRecordAppeal, getRecordDetail, type VerificationResultDTO, type LikeDTO, type RecordAppealDTO } from '@/api/client'
import {
  buildRecordFlow,
  businessReasonNote,
  businessReasonTone,
  resolveBusinessReasonLabel,
  verdictLabel as formatVerdictLabel,
} from '@/utils/record-flow'

const route = useRoute()
const router = useRouter()

const recordId = ref<string>('')
const verifyResult = ref<VerificationResultDTO | null>(null)
const polling = ref(false)
const pollError = ref('')
const verifying = ref(false)
let pollTimer: number | null = null

const likeInfo = ref<LikeDTO | null>(null)
const likeLoading = ref(false)
const likeError = ref('')

const appealReason = ref('')
const appealing = ref(false)
const appealResult = ref<any>(null)
const appealError = ref('')
const appeal = ref<RecordAppealDTO | null>(null)
const contributionState = ref<string | null | undefined>(undefined)

const appealExists = computed(() => appeal.value?.status != null)
const finalAppealStatus = computed(() => appeal.value?.status === 1 || appeal.value?.status === 2)
const overturned = computed(() => verifyResult.value?.initialVerdict === 2 && verifyResult.value?.verdict === 1)
const decisionReasons = computed(() => verifyResult.value?.decisionReasons || [])
const initialBusinessReasonLabel = computed(() => resolveBusinessReasonLabel(
  verifyResult.value?.businessReasonCode,
  verifyResult.value?.businessReasonLabel,
))
const initialBusinessReasonTone = computed(() => businessReasonTone(verifyResult.value?.businessReasonCode))
const initialBusinessReasonNote = computed(() => businessReasonNote(verifyResult.value?.businessReasonCode))

const decisionReasonHeading = computed(() => {
  if (initialBusinessReasonLabel.value) return '初判规则明细'
  if (verifyResult.value?.verdict === 2) return '未通过的原因'
  if (overturned.value) return '初判未通过的原因'
  if (verifyResult.value?.verdict === 1) return '判定依据'
  return '判定原因'
})

const appealFinalLabel = computed(() => {
  if (appeal.value?.status === 1) return '改判通过（申诉成立）'
  if (appeal.value?.status === 2) return '维持拒绝（申诉不成立）'
  return ''
})

// 已提交 → 人工复核中 → 终判结果；终判结果始终保留申诉原文与公开理由
const appealTracking = computed(() => {
  const status = appeal.value?.status
  const exists = status != null
  const finalResult = status === 1
    ? '终判改判通过：申诉成立，记录复审通过。'
    : status === 2
      ? '终判维持拒绝：申诉不成立，维持原判。'
      : ''
  return {
    appealExists: exists,
    step: status === 0 ? 1 : 2,
    submittedDesc: appeal.value?.createdAt
      ? `提交于 ${formatWhen(appeal.value.createdAt)}`
      : (status === 0 ? '已提交，等待进入人工复核' : '已提交'),
    reviewDesc: status === 0 ? '排队复核中…' : '管理员已复核',
    finalDesc: status === 0 ? '等待终判' : finalResult,
    finalStatus: status === 2 ? 'error' : 'finish',
    disabled: exists || verifyResult.value?.verdict !== 2,
  }
})

const flowSteps = computed(() => buildRecordFlow({
  verdict: verifyResult.value?.verdict,
  initialVerdict: verifyResult.value?.initialVerdict,
  appealStatus: appeal.value?.status,
  contributionState: contributionState.value,
  businessReasonCode: verifyResult.value?.businessReasonCode,
  businessReasonLabel: verifyResult.value?.businessReasonLabel,
}))

function formatWhen(value?: string): string {
  return value ? value.replace('T', ' ').slice(0, 19) : ''
}

/** 拉取申诉追踪信息（归属由服务端校验；非所有者 403 时静默不展示）。 */
async function fetchAppeal(quiet = false) {
  if (!recordId.value) return
  try {
    const res = await getRecordAppeal(recordId.value)
    appeal.value = res.data ?? null
  } catch (e: any) {
    if (e.code === 1002 || e.status === 403) {
      appeal.value = null
      return
    }
    if (!quiet) {
      const msg = e.code ? `[${e.code}] ${e.message}` : (e.message || '查询申诉状态失败')
      console.warn(msg)
    }
  }
}

/** 仅从记录详情补充榜单贡献状态；公开记录的非所有者无法读详情时保持等待，不误报失败。 */
async function fetchFlowDetail() {
  if (!recordId.value) return
  try {
    const res = await getRecordDetail(recordId.value)
    contributionState.value = res.data?.leaderboardContribution?.state ?? 'UNAVAILABLE'
    if (!verifyResult.value && res.data?.verificationResult) {
      verifyResult.value = res.data.verificationResult
    }
    if (res.data?.appeal) {
      appeal.value = res.data.appeal
    }
  } catch (e: any) {
    if (e.code === 1002 || e.status === 403) {
      contributionState.value = null
    } else {
      contributionState.value = 'UNAVAILABLE'
    }
  }
}

const verdictLabel = computed(() => formatVerdictLabel(verifyResult.value?.verdict))
const verdictColor = computed(() => {
  const v = verifyResult.value?.verdict
  return v === 1 ? 'green' : v === 2 ? 'red' : 'blue'
})

function loadFromSession() {
  try {
    const raw = sessionStorage.getItem('sports_record_ids')
    const ids: number[] = raw ? JSON.parse(raw) : []
    if (ids.length) {
      recordId.value = String(ids[0])
    }
  } catch {}
  if (route.query.id) {
    recordId.value = String(route.query.id)
  }
}

async function fetchVerify(quiet = false) {
  if (!recordId.value) return
  try {
    const res = await getVerifyResult(recordId.value)
    verifyResult.value = res.data
    verifying.value = res.data.verdict === 0
    pollError.value = ''
    if (res.data.verdict === 1) {
      await fetchLike(true)
    }
    // 有申诉的记录无论当前 verdict 是拒绝还是已改判通过，都保留申诉历史。
    await fetchAppeal(true)
    await fetchFlowDetail()
    return res.data.verdict
  } catch (e: any) {
    if (!quiet) pollError.value = e.code ? `[${e.code}] ${e.message}` : (e.message || '查询失败')
    verifying.value = false
    return null
  }
}

async function fetchLike(quiet=false) {
  if (!recordId.value) return
  try {
    const res = await getRecordLike(recordId.value)
    likeInfo.value = res.data
    likeError.value = ''
  } catch (e: any) {
    if (!quiet) likeError.value = e.code ? `[${e.code}] ${e.message}` : e.message
  }
}

async function toggleLike() {
  if (!recordId.value || likeLoading.value) return
  likeLoading.value = true
  likeError.value = ''
  try {
    const isLiked = likeInfo.value?.liked
    if (isLiked) {
      await unlikeRecord(recordId.value)
    } else {
      await likeRecord(recordId.value)
    }
    await fetchLike()
  } catch (e: any) {
    const code = e.code
    if (code === 6001) {
      likeError.value = '[6001] 未通过校验的记录不可点赞'
    } else {
      likeError.value = e.code ? `[${e.code}] ${e.message}` : (e.message || '操作失败')
    }
  } finally {
    likeLoading.value = false
  }
}

async function onAppeal() {
  if (!recordId.value || !appealReason.value.trim() || appealing.value) return
  appealing.value = true
  appealError.value = ''
  appealResult.value = null
  try {
    const res = await submitAppeal(recordId.value, appealReason.value.trim())
    appealResult.value = res.data
    // 提交成功后记录进入申诉中；重新拉取判定、申诉和榜单阶段。
    await fetchVerify(true)
  } catch (e: any) {
    appealError.value = e.code ? `[${e.code}] ${e.message}` : (e.message || '申诉失败')
  } finally {
    appealing.value = false
  }
}

function startPoll() {
  stopPoll()
  polling.value = true
  pollError.value = ''
  fetchVerify()
  pollTimer = window.setInterval(async () => {
    await fetchVerify(true)
  }, 3000)
}

function stopPoll() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  polling.value = false
}

function goSubmit() {
  router.push('/record-submit')
}

onMounted(() => {
  loadFromSession()
  if (recordId.value) {
    fetchVerify()
    fetchLike(true)
  }
})

onUnmounted(() => {
  stopPoll()
})
</script>
