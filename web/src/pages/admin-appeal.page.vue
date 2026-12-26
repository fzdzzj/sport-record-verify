<template>
  <div class="max-w-6xl mx-auto">
    <a-alert
      v-if="role !== 'ADMIN'"
      type="error"
      message="403 无权限：仅 ADMIN 可以查看申诉案件并终判。请使用管理员账号登录。"
      show-icon
    />

    <template v-if="role === 'ADMIN'">
      <a-card title="申诉待审列表" class="mb-4">
        <p class="text-gray-600 mb-3">
          从待审列表点击“查看案件”，即可在同一屏核对初判证据、用户申诉理由并完成终判。按旧流程也可以输入申诉编号打开。
        </p>
        <div class="flex flex-wrap items-center gap-2 mb-3">
          <a-input
            v-model:value="lookupId"
            placeholder="申诉编号"
            style="width: 180px"
            @pressEnter="openCase(lookupId)"
          />
          <a-button :loading="caseLoading" @click="openCase(lookupId)">打开案件</a-button>
          <a-button :loading="pendingLoading" @click="loadPending">刷新待审列表</a-button>
          <span class="text-xs text-gray-500">待审 {{ pendingRows.length }} 条</span>
        </div>
        <a-alert v-if="pendingError" type="error" :message="pendingError" class="mb-2" />
        <a-table
          :data-source="pendingRows"
          :columns="pendingColumns"
          :pagination="false"
          size="small"
          row-key="id"
          :loading="pendingLoading"
          :scroll="{ x: 760 }"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'action'">
              <a-button size="small" type="primary" ghost @click="openCase(record.id)">查看案件</a-button>
            </template>
          </template>
          <template #emptyText>
            {{ pendingLoading ? '加载中…' : '暂无待审申诉' }}
          </template>
        </a-table>
      </a-card>

      <a-alert v-if="caseError" type="error" :message="caseError" class="mb-4" show-icon />

      <a-spin :spinning="caseLoading">
        <div v-if="selectedCase">
          <a-card class="mb-4">
            <template #title>
              案件 #{{ selectedCase.appeal.id }} · 记录 #{{ selectedCase.appeal.recordId }}
            </template>
            <template #extra>
              <a-tag :color="appealStatusColor(selectedCase.appeal.status)">
                {{ appealStatusLabel(selectedCase.appeal.status) }}
              </a-tag>
            </template>

            <p class="text-sm text-gray-600 mb-3">
              申诉用户 {{ selectedCase.appeal.userId }}
              <span v-if="selectedCase.appeal.createdAt"> · 提交于 {{ formatWhen(selectedCase.appeal.createdAt) }}</span>
            </p>

            <RecordFlowSteps :steps="caseFlowSteps" />

            <div class="appeal-case-grid">
              <a-card size="small" title="初判证据（运动判定）" class="min-w-0">
                <template v-if="selectedCase.verification">
                  <div class="flex flex-wrap items-center gap-2">
                    <a-tag>当前：{{ verdictLabel(selectedCase.verification.verdict) }}</a-tag>
                    <a-tag v-if="showInitialVerdict">
                      初判：{{ verdictLabel(selectedCase.verification.initialVerdict) }}
                    </a-tag>
                    <span v-if="selectedCase.verification.score != null" class="text-xs text-gray-500">
                      评分 {{ selectedCase.verification.score }}
                    </span>
                    <span v-if="selectedCase.verification.checkedAt" class="text-xs text-gray-500">
                      判定时间 {{ formatWhen(selectedCase.verification.checkedAt) }}
                    </span>
                  </div>

                  <div v-if="initialBusinessReasonLabel" class="mt-3" data-testid="admin-initial-business-reason">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="font-medium">初判业务原因</span>
                      <a-tag :color="initialBusinessReasonTone">{{ initialBusinessReasonLabel }}</a-tag>
                    </div>
                    <p class="mt-1 text-xs text-gray-600">{{ initialBusinessReasonNote }}</p>
                  </div>

                  <div class="mt-3">
                    <div class="font-medium mb-1">初判规则明细</div>
                    <ul v-if="selectedCase.verification.decisionReasons?.length" class="space-y-2">
                      <li
                        v-for="reason in selectedCase.verification.decisionReasons"
                        :key="`${reason.rule}-${reason.level}`"
                        class="text-sm"
                      >
                        <span class="font-medium">{{ reason.title }}</span>
                        <span v-if="reason.occurrences > 1" class="text-xs text-gray-500">
                          （{{ reason.occurrences }} 处）
                        </span>
                        <div class="text-gray-600">{{ reason.detail }}</div>
                      </li>
                    </ul>
                    <p v-else class="text-sm text-gray-500">未归纳出可读原因，请查看下方原始证据。</p>
                  </div>

                  <div class="mt-4">
                    <div class="font-medium mb-1">原始 ruleHits 证据（仅管理员可见）</div>
                    <pre class="evidence-pre">{{ rawEvidence }}</pre>
                  </div>
                </template>
                <a-alert v-else type="warning" message="初判证据暂不可查，请稍后重试。" />
              </a-card>

              <div class="min-w-0">
                <a-card size="small" title="用户申诉理由" class="mb-4">
                  <div class="text-sm whitespace-pre-wrap">{{ selectedCase.appeal.reason || '用户未填写申诉理由' }}</div>
                  <a-timeline v-if="selectedCase.appeal.createdAt || finalAppeal" class="mt-4">
                    <a-timeline-item :color="pendingAppeal ? 'blue' : 'green'">
                      <div class="text-sm">用户提交申诉</div>
                      <div class="text-xs text-gray-500">{{ formatWhen(selectedCase.appeal.createdAt) || '时间未知' }}</div>
                    </a-timeline-item>
                    <a-timeline-item v-if="finalAppeal" :color="selectedCase.appeal.status === 2 ? 'red' : 'green'">
                      <div class="text-sm">{{ appealStatusLabel(selectedCase.appeal.status) }}</div>
                      <div class="text-xs text-gray-500">
                        {{ formatWhen(selectedCase.appeal.reviewedAt) || '时间未知' }}
                      </div>
                      <div class="text-xs text-gray-600 mt-1">
                        终判理由：{{ selectedCase.appeal.recheckResult || '未填写' }}
                      </div>
                    </a-timeline-item>
                  </a-timeline>
                </a-card>

                <a-card size="small" title="终判操作">
                  <template v-if="pendingAppeal">
                    <div
                      v-if="caseState === 'pending-record-unavailable'"
                      class="mb-3"
                      data-testid="case-record-unavailable"
                    >
                      <a-alert
                        type="warning"
                        show-icon
                        message="记录摘要暂不可查，暂不能执行终判操作"
                        description="记录服务暂不可用；初判证据与用户申诉理由仍可查看，请待记录服务恢复后刷新重试。"
                      />
                    </div>
                    <div
                      v-else-if="caseState === 'pending-record-status-changed'"
                      class="mb-3"
                      data-testid="case-record-status-changed"
                    >
                      <a-alert
                        type="warning"
                        show-icon
                        message="记录状态已变化，当前不可执行终判操作"
                        description="记录摘要可查，但记录已不在 APPEALING（申诉中）状态；请刷新核对最新状态后再处理。"
                      />
                    </div>
                    <p class="text-sm text-gray-600 mb-3">
                      改判通过会让记录进入计榜流程；维持拒绝会保留原判并撤回已有贡献。请填写将向记录所有者展示的终判理由。
                    </p>
                    <a-form-item label="复核操作人" required>
                      <a-input v-model:value="reviewForm.operator" placeholder="admin" />
                    </a-form-item>
                    <a-form-item label="终判理由（将向记录所有者展示）" required>
                      <a-textarea
                        v-model:value="reviewForm.recheckResult"
                        :rows="4"
                        :maxlength="500"
                        show-count
                        placeholder="例如：复核轨迹与设备记录后，确认申诉成立 / 维持原判。"
                      />
                    </a-form-item>
                    <div class="flex flex-wrap gap-2 mt-2">
                      <a-button
                        type="primary"
                        :loading="reviewing"
                        :disabled="!canReviewCase"
                        @click="onReview(true)"
                      >
                        改判通过（进入计榜流程）
                      </a-button>
                      <a-button danger :loading="reviewing" :disabled="!canReviewCase" @click="onReview(false)">
                        维持拒绝
                      </a-button>
                    </div>
                  </template>
                  <template v-else>
                    <a-alert
                      :type="selectedCase.appeal.status === 1 ? 'success' : 'warning'"
                      :message="`案件已终判：${appealStatusLabel(selectedCase.appeal.status)}`"
                      show-icon
                    >
                      <template #description>
                        <div>终判理由：{{ selectedCase.appeal.recheckResult || '未填写' }}</div>
                        <div v-if="selectedCase.appeal.reviewedAt" class="text-xs mt-1">
                          终判时间：{{ formatWhen(selectedCase.appeal.reviewedAt) }}
                        </div>
                      </template>
                    </a-alert>
                    <div v-if="caseSyncPending" class="text-xs text-blue-600 mt-2" data-testid="case-syncing">
                      同步中：终判结论已保存，记录状态与榜单贡献尚待同步；不能改为另一种终判结论。
                    </div>
                    <div
                      v-else-if="caseState === 'final-effective'"
                      class="text-xs text-gray-500 mt-2"
                      data-testid="case-effective"
                    >
                      终判结论已生效，不能再改为另一种结论。
                    </div>
                    <div
                      v-else-if="caseState === 'final-record-unavailable'"
                      class="mt-2"
                      data-testid="case-record-unavailable"
                    >
                      <a-alert
                        type="warning"
                        show-icon
                        message="记录摘要暂不可查，无法确认终判结论是否已生效"
                        description="终判结论已保存；记录服务暂不可用，请待记录服务恢复后刷新核对。在确认生效前不能改为另一种终判结论。"
                      />
                    </div>
                    <div
                      v-else-if="caseState === 'final-not-effective'"
                      class="mt-2"
                      data-testid="case-not-effective"
                    >
                      <a-alert
                        type="warning"
                        show-icon
                        message="终判结论已保存，但记录尚未到对应终态，不能确认已生效"
                        description="请稍后刷新核对记录状态；在确认生效前不能改为另一种终判结论。"
                      />
                    </div>
                    <div v-else class="text-xs text-gray-500 mt-2" data-testid="case-state-unknown">
                      暂无法确认终判结论状态，请刷新重试。
                    </div>
                  </template>

                  <a-alert v-if="reviewError" type="error" :message="reviewError" class="mt-3" show-icon />
                  <a-alert v-if="reviewResult" type="success" class="mt-3">
                    终判成功：{{ appealStatusLabel(reviewResult.status) }}
                    <div v-if="reviewResult.recheckResult">已保存终判理由：{{ reviewResult.recheckResult }}</div>
                    <div class="mt-1 text-xs">
                      <router-link :to="`/verdict?id=${reviewResult.recordId}`" class="text-blue-600 hover:underline">
                        查看记录最新判定结果 →
                      </router-link>
                    </div>
                  </a-alert>
                </a-card>
              </div>
            </div>
          </a-card>
        </div>

        <a-card v-else title="案件详情">
          <a-empty description="请从上方待审列表选择一个案件。">
            <a-alert
              type="info"
              message="初判证据、用户申诉理由和终判操作会在这里同屏展示，无需手工抄录记录编号。"
              show-icon
            />
          </a-empty>
        </a-card>
      </a-spin>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useRoute } from 'vue-router/auto'
import { getRole } from '@/utils/token'
import {
  reviewAppeal,
  fetchPendingAppeals,
  fetchAppealCase,
  type AppealDTO,
  type AppealCaseDTO,
} from '@/api/client'
import RecordFlowSteps from '@/components/RecordFlowSteps.vue'
import {
  canReviewAppealCase,
  resolveAdminAppealCaseState,
} from '@/utils/admin-appeal-case'
import {
  appealStatusLabel,
  buildRecordFlow,
  businessReasonNote,
  businessReasonTone,
  resolveBusinessReasonLabel,
  verdictLabel,
} from '@/utils/record-flow'

const route = useRoute()
const role = computed(() => getRole() || '')

const lookupId = ref('')
const pendingRows = ref<AppealDTO[]>([])
const pendingLoading = ref(false)
const pendingError = ref('')

const selectedCase = ref<AppealCaseDTO | null>(null)
const caseLoading = ref(false)
const caseError = ref('')

const reviewForm = ref({ operator: 'admin', recheckResult: '' })
const reviewing = ref(false)
const reviewResult = ref<AppealDTO | null>(null)
const reviewError = ref('')

const pendingColumns = [
  { title: '申诉编号', dataIndex: 'id', key: 'id', width: 90 },
  { title: '记录编号', dataIndex: 'recordId', key: 'recordId', width: 90 },
  { title: '申诉人', dataIndex: 'userId', key: 'userId', width: 90 },
  { title: '申诉理由', dataIndex: 'reason', key: 'reason' },
  { title: '提交时间', dataIndex: 'createdAt', key: 'createdAt', width: 170 },
  { title: '操作', dataIndex: 'action', key: 'action', width: 100 },
]

const pendingAppeal = computed(() => selectedCase.value?.appeal.status === 0)
const finalAppeal = computed(() => selectedCase.value?.appeal.status === 1 || selectedCase.value?.appeal.status === 2)
const caseState = computed(() => resolveAdminAppealCaseState({
  appealStatus: selectedCase.value?.appeal.status,
  recordQueryStatus: selectedCase.value?.recordQueryStatus,
  recordStatus: selectedCase.value?.record?.status,
}))
const canReviewCase = computed(() => canReviewAppealCase(caseState.value))
const caseSyncPending = computed(() => caseState.value === 'final-syncing')
const initialBusinessReasonLabel = computed(() => resolveBusinessReasonLabel(
  selectedCase.value?.verification?.businessReasonCode,
  selectedCase.value?.verification?.businessReasonLabel,
))
const initialBusinessReasonTone = computed(() => businessReasonTone(selectedCase.value?.verification?.businessReasonCode))
const initialBusinessReasonNote = computed(() => businessReasonNote(selectedCase.value?.verification?.businessReasonCode))
const showInitialVerdict = computed(() => {
  const verification = selectedCase.value?.verification
  return verification?.initialVerdict != null && verification.initialVerdict !== verification.verdict
})

const rawEvidence = computed(() => {
  const ruleHits = selectedCase.value?.verification?.ruleHits
  if (!ruleHits) return '暂无原始证据'
  try {
    return JSON.stringify(JSON.parse(ruleHits), null, 2)
  } catch {
    return ruleHits
  }
})

const caseFlowSteps = computed(() => buildRecordFlow({
  verdict: selectedCase.value?.verification?.verdict,
  initialVerdict: selectedCase.value?.verification?.initialVerdict,
  appealStatus: selectedCase.value?.appeal.status,
  contributionState: caseSyncPending.value ? 'SYNCING' : undefined,
  businessReasonCode: selectedCase.value?.verification?.businessReasonCode,
  businessReasonLabel: selectedCase.value?.verification?.businessReasonLabel,
}))

function formatWhen(value?: string): string {
  return value ? value.replace('T', ' ').slice(0, 19) : ''
}

function appealStatusColor(status: number): string {
  if (status === 1) return 'green'
  if (status === 2) return 'red'
  return 'orange'
}

function fillReviewForm(appeal: AppealDTO) {
  reviewForm.value.operator = appeal.operator || reviewForm.value.operator || 'admin'
  reviewForm.value.recheckResult = appeal.recheckResult || ''
}

/** 拉取待审列表 */
async function loadPending() {
  if (role.value !== 'ADMIN') return
  pendingLoading.value = true
  pendingError.value = ''
  try {
    const res = await fetchPendingAppeals()
    pendingRows.value = res.data || []
  } catch (e: any) {
    pendingError.value = (e.code ? `[${e.code}] ` : '') + (e.message || '加载待审列表失败')
  } finally {
    pendingLoading.value = false
  }
}

/** 待审列表点进案件或按旧编号入口打开：同屏读取初判证据、申诉理由和记录摘要。 */
async function openCase(rawId: number | string, keepReviewMessage = false) {
  const id = String(rawId || '').trim()
  if (!id) {
    caseError.value = '请输入申诉编号'
    return
  }
  lookupId.value = id
  caseLoading.value = true
  caseError.value = ''
  if (!keepReviewMessage) {
    reviewResult.value = null
    reviewError.value = ''
  }
  try {
    const res = await fetchAppealCase(id)
    selectedCase.value = res.data
    fillReviewForm(res.data.appeal)
  } catch (e: any) {
    selectedCase.value = null
    caseError.value = (e.code ? `[${e.code}] ` : '') + (e.message || '加载案件失败')
  } finally {
    caseLoading.value = false
  }
}

onMounted(() => {
  const qId = route.query.appealId || route.query.id
  if (qId) {
    openCase(String(qId))
  }
  loadPending()
})

async function onReview(pass: boolean) {
  if (!selectedCase.value) return
  if (!canReviewCase.value) {
    reviewError.value = caseState.value === 'pending-record-status-changed'
      ? '记录状态已变化，当前不在 APPEALING 状态，暂不能执行终判操作，请刷新重试'
      : '记录摘要暂不可查，暂不能执行终判操作，请稍后重试'
    return
  }
  if (!reviewForm.value.operator.trim()) {
    reviewError.value = '请填写复核操作人'
    return
  }
  if (!reviewForm.value.recheckResult.trim()) {
    reviewError.value = '请填写将向记录所有者展示的终判理由'
    return
  }
  reviewing.value = true
  reviewError.value = ''
  reviewResult.value = null
  const appealId = selectedCase.value.appeal.id
  try {
    const res = await reviewAppeal(appealId, {
      operator: reviewForm.value.operator.trim(),
      pass,
      recheckResult: reviewForm.value.recheckResult.trim(),
    })
    reviewResult.value = res.data
    await loadPending()
    await openCase(appealId, true)
  } catch (e: any) {
    reviewError.value = (e.code ? `[${e.code}] ` : '') + (e.message || '终判失败')
  } finally {
    reviewing.value = false
  }
}
</script>

<style scoped>
/* Tailwind utilities are not emitted by this project's current build; keep the
   admin evidence / appeal columns truly side-by-side on desktop without it. */
.appeal-case-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

@media (min-width: 1024px) {
  .appeal-case-grid {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
}

.evidence-pre {
  margin: 0;
  padding: 8px;
  max-width: 100%;
  max-height: 320px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  line-height: 1.45;
  border: 1px solid #e5e7eb;
  border-radius: 6px;
  background: #f9fafb;
}
</style>
