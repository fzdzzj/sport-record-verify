<template>
  <div class="max-w-4xl mx-auto">
    <a-card title="提交记录 - 样例轨迹" class="mb-4">
      <p class="mb-4 text-gray-600">使用内置合法样例轨迹（TrackPointDTO 数组，来自真实路网匹配样例）。提交走 <code>POST /record/api/records</code>。鉴权开启时不携带 userId（网关注入）。</p>

      <a-form layout="vertical">
        <a-form-item label="运动类型 (sportType)">
          <a-select v-model:value="sportType" style="width: 200px">
            <a-select-option :value="1">1 - RUNNING</a-select-option>
            <a-select-option :value="2">2 - CYCLING</a-select-option>
            <a-select-option :value="3">3 - WALKING</a-select-option>
          </a-select>
        </a-form-item>

        <a-form-item label="可见性 (visibility，TASK-221)">
          <a-radio-group v-model:value="visibility">
            <a-radio :value="0">公开</a-radio>
            <a-radio :value="1">好友可见</a-radio>
            <a-radio :value="2">仅自己</a-radio>
          </a-radio-group>
          <div class="mt-1 text-xs text-gray-500">公开=所有人可查看；好友可见=仅好友可查看；仅自己=仅本人可查看。仅「公开」、校验通过且核定量程 &gt; 0 的记录计入总榜/赛段榜；「好友可见」「仅自己」不入榜。</div>
        </a-form-item>

        <a-form-item label="样例轨迹 (内置 10 点)">
          <a-button @click="loadSample" class="mr-2">加载内置样例</a-button>
          <a-button @click="clearPoints" class="mr-2">清空</a-button>
          <!-- TASK-245 B28：导入本地 .gpx 文件并自动解析填充 -->
          <a-upload
            :show-upload-list="false"
            :before-upload="onImportGpx"
            accept=".gpx,application/gpx+xml,text/xml"
          >
            <a-button>导入 GPX 文件</a-button>
          </a-upload>
          <div class="mt-2 text-xs text-gray-500">points 数量: {{ points.length }} （必须 ≥1）</div>
          <div v-if="points.length" class="mt-1 text-xs text-gray-500">
            推导字段（TASK-234，随提交一并下发）：startTime={{ startTime }} / endTime={{ endTime }} / duration={{ duration }}s / distance={{ distance }}km
          </div>
          <pre v-if="points.length" class="mt-1 text-xs bg-gray-50 p-2 rounded max-h-24 overflow-auto">{{ JSON.stringify(points.slice(0,3), null, 2) }} ... (共 {{ points.length }} 点)</pre>

          <!-- 导入/内置样例均先展示路线 SVG + 摘要 + 明确警告，提交前即可发现缺时间戳/断点/可见性影响 -->
          <div v-if="points.length" class="mt-3 space-y-3" data-testid="track-preview">
            <div class="rounded border border-gray-200 bg-white p-3">
              <div class="mb-2 text-sm font-medium">路线预览</div>
              <svg
                :viewBox="`0 0 ${ROUTE_WIDTH} ${ROUTE_HEIGHT}`"
                class="h-40 w-full rounded bg-gray-50"
                role="img"
                aria-label="轨迹路线预览"
              >
                <polyline
                  v-if="routePreview.polyline"
                  :points="routePreview.polyline"
                  fill="none"
                  stroke="#1677ff"
                  stroke-width="2.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
                <circle
                  v-if="routePreview.showSingle"
                  :cx="routePreview.singleX"
                  :cy="routePreview.singleY"
                  r="3.5"
                  fill="#1677ff"
                />
              </svg>
            </div>

            <div class="rounded border border-gray-200 bg-gray-50 p-3 text-sm">
              <div class="mb-1 font-medium">轨迹摘要</div>
              <div class="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3">
                <div>点数：{{ summary.pointCount }}</div>
                <div>里程：{{ summary.distanceKm.toFixed(2) }} km</div>
                <div>时长：{{ formatDuration(summary.durationSeconds) }}</div>
                <div class="col-span-2">起止时间：{{ formatDateTime(summary.startTime) }} ~ {{ formatDateTime(summary.endTime) }}</div>
                <div>缺失时间戳：{{ summary.missingTimeCount }} 个</div>
                <div>明显断点：{{ summary.breakCount }} 处</div>
                <div class="col-span-2 sm:col-span-3">
                  <template v-if="summary.hasElevationData">
                    海拔（米）：最低 {{ formatEle(summary.minElevation) }} / 最高 {{ formatEle(summary.maxElevation) }} / 累计爬升 {{ summary.elevationGain.toFixed(2) }} / 累计下降 {{ summary.elevationLoss.toFixed(2) }}
                  </template>
                  <template v-else>海拔：暂无海拔数据</template>
                </div>
              </div>
            </div>

            <div class="rounded border-l-4 border-amber-500 bg-amber-50 p-3 text-xs text-amber-900" role="note" data-testid="import-warnings">
              <div class="mb-1 font-medium">导入预览警告</div>
              <div>
                时间戳：
                <template v-if="summary.missingTimeCount > 0">缺失 {{ summary.missingTimeCount }} 个（缺失点的时间戳已按首点递推合成，仅供预览，不是原始数据）</template>
                <template v-else-if="summary.invalidTimeCount === 0">全部可解析</template>
                <template v-if="summary.invalidTimeCount > 0">{{ summary.missingTimeCount > 0 ? '；' : '' }}无效 {{ summary.invalidTimeCount }} 个（无法解析，已按缺失合成时间戳）</template>
              </div>
              <div v-if="summary.breakCount > 0">
                明显断点：{{ summary.breakCount }} 处；
                <span v-for="(b, i) in summary.breaks.slice(0, 5)" :key="b.index">{{ i > 0 ? '；' : '' }}点位下标 {{ b.index }}（距前点 {{ Math.round(b.distanceFromPrevMeters) }} m，间隔 {{ b.timeGapSeconds.toFixed(1) }} s）</span>
                <span v-if="summary.breakCount > 5">；… 其余 {{ summary.breakCount - 5 }} 处</span>
              </div>
              <div v-else>明显断点：未发现（相邻点距离均不超过 1000 m 且时间间隔均不超过 300 s）。</div>
              <div>
                当前可见性「{{ visibilityLabel }}」：{{ visibilityAudience }}。
                计榜影响：仅「公开」且校验通过、核定量程 &gt; 0 的记录计入总榜/赛段榜；「好友可见」「仅自己」不入榜。
              </div>
            </div>

            <div
              v-if="duplicateRecordId != null"
              class="rounded border border-orange-300 bg-orange-50 p-3 text-sm text-orange-900"
              data-testid="duplicate-activity-hint"
            >
              <div class="mb-2">
                重复导入：本次活动与上次成功提交的记录 #{{ duplicateRecordId }} 相同（已定位原记录）。仍可点击提交，服务端将按活动指纹返回 3004 并定位原记录，不会新增记录。
              </div>
              <a-button size="small" @click="goToRecordDetail(duplicateRecordId)">查看原记录</a-button>
            </div>
          </div>
        </a-form-item>

        <a-form-item>
          <a-button type="primary" :loading="submitting" @click="onSubmit" :disabled="points.length === 0">提交记录</a-button>
        </a-form-item>
      </a-form>

      <a-alert v-if="submitResult" :type="submitResult.duplicated ? 'warning' : 'success'" class="mt-4">
        <template #message>{{ submitResult.duplicated ? '提交结果（重复记录，已定位原记录）' : '提交结果' }}</template>
        <template #description>
          <div>recordId: <b>{{ submitResult.recordId }}</b></div>
          <div>status: {{ submitResult.status }} (0=SUBMITTED,1=VERIFYING,...)</div>
          <div>duplicated: {{ submitResult.duplicated }}</div>
          <div v-if="submitResult.duplicated">重复记录：已定位原记录，未新增记录。</div>
          <div v-if="submitResult.message">{{ submitResult.message }}</div>
          <a-button size="small" class="mt-2" @click="saveToSession(submitResult.recordId)">保存到本会话 (sessionStorage)</a-button>
          <a-button size="small" class="mt-2 ml-2" @click="goToVerdict(submitResult.recordId)">去判定页</a-button>
          <a-button size="small" class="mt-2 ml-2" @click="goToRecordDetail(submitResult.recordId)">
            {{ submitResult.duplicated ? '查看原记录' : '查看记录详情' }}
          </a-button>
        </template>
      </a-alert>

      <a-alert v-if="submitError" type="error" class="mt-4">
        <template #message>{{ submitError }}</template>
        <template #description>{{ submitErrorHint }}</template>
      </a-alert>
    </a-card>

    <a-card title="本会话记录 (sessionStorage 快捷入口；服务端持久化列表见首页「我的记录」)" class="mb-4">
      <div v-if="sessionRecords.length === 0" class="text-gray-500">暂无。提交后点击「保存到本会话」。</div>
      <a-list v-else :data-source="sessionRecords" size="small">
        <template #renderItem="{ item }">
          <a-list-item>
            recordId: <b>{{ item }}</b>
            <a-button size="small" class="ml-2" @click="goToVerdict(item)">查看判定</a-button>
            <a-button size="small" class="ml-1" @click="fetchMyUserId(item)">提取我的 userId</a-button>
            <a-button size="small" danger class="ml-1" @click="removeFromSession(item)">移除</a-button>
          </a-list-item>
        </template>
      </a-list>
      <div class="mt-2 text-xs text-gray-500">说明：本卡片仅是本会话内的提交快捷入口（sessionStorage）。服务端已提供持久化「我的记录」列表与个人统计：GET /record/api/records/my（过滤+分页，TASK-211/224）与 GET /record/api/records/my/stats（TASK-231），入口见首页「我的记录 / 个人统计」。</div>
    </a-card>

    <a-card title="我的 userId (从轨迹点提取)" v-if="myUserId">
      <div>当前会话 myUserId: <b>{{ myUserId }}</b> （可用于好友申请 target）</div>
      <div class="text-xs">（提交记录后通过 /points 提取；存储于 sessionStorage）</div>
    </a-card>

    <a-alert type="info" class="mt-4">
      提示：提交后立即可查 points；判定异步（MQ），用 verdict 轮询。重复提交返回 3004 + 原结果。
    </a-alert>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router/auto'
import { submitRecord, SAMPLE_TRACK_POINTS, getRecordPoints, type RecordSubmitDTO, type RecordSubmitResultDTO, type TrackPointDTO } from '@/api/client'
import { parseGpxDetailed } from '@/utils/gpx'
import { analyzeTrack } from '@/utils/track-analysis'
import { activityKey } from '@/utils/activity-key'
import { message } from 'ant-design-vue'

const router = useRouter()

const sportType = ref(1)
const visibility = ref(0)
const points = ref<TrackPointDTO[]>([])
const requestId = ref('')
const submitting = ref(false)
const submitResult = ref<RecordSubmitResultDTO | null>(null)
const submitError = ref('')
const submitErrorHint = ref('')
const sessionRecords = ref<number[]>([])
const myUserId = ref<number | null>(null)

// TASK-234：样例/导入轨迹推导出的关键字段（随提交一并带齐，
// 与服务端「缺字段时按轨迹首末点/相邻点 Haversine 推导」口径一致）
const startTime = ref('')
const endTime = ref('')
const duration = ref(0)
const distance = ref(0)

// 解析诊断（缺失/无效时间戳数）：缺失时间戳的 ts 由 parseGpx 合成，摘要必须显式带入计数
const missingTimeCount = ref(0)
const invalidTimeCount = ref(0)

// 上次成功提交的活动签名（sessionStorage）：再次导入同一活动时立即提示重复并定位原记录
const lastSubmission = ref<{ key: string; recordId: number } | null>(null)
// 提交成功/3004 后对当前活动抑制重复提示（结果 alert 已展示原记录）；再次导入同一文件时解除抑制
const duplicateSuppressedKey = ref<string | null>(null)

const summary = computed(() => analyzeTrack(points.value, {
  missingTimeCount: missingTimeCount.value,
  invalidTimeCount: invalidTimeCount.value,
}))
const currentActivityKey = computed(() => activityKey(sportType.value, points.value))
const duplicateRecordId = computed<number | null>(() => {
  const last = lastSubmission.value
  if (!last || points.value.length === 0) return null
  if (last.key !== currentActivityKey.value) return null
  if (duplicateSuppressedKey.value === last.key) return null
  return last.recordId
})
const visibilityLabel = computed(() => ({ 0: '公开', 1: '好友可见', 2: '仅自己' } as Record<number, string>)[visibility.value] ?? '未知')
const visibilityAudience = computed(() => ({ 0: '所有人可查看', 1: '仅好友可查看', 2: '仅本人可查看' } as Record<number, string>)[visibility.value] ?? '未知')

// ==================== 路线 SVG 预览（零依赖，按经纬度包围盒等比缩放） ====================

const ROUTE_WIDTH = 320
const ROUTE_HEIGHT = 140
const ROUTE_PADDING = 12

interface RoutePreview {
  polyline: string
  showSingle: boolean
  singleX: number
  singleY: number
}

const routePreview = computed<RoutePreview>(() => {
  const pts = points.value
  if (pts.length === 0) return { polyline: '', showSingle: false, singleX: 0, singleY: 0 }
  let minLat = Number.POSITIVE_INFINITY
  let maxLat = Number.NEGATIVE_INFINITY
  let minLng = Number.POSITIVE_INFINITY
  let maxLng = Number.NEGATIVE_INFINITY
  for (const p of pts) {
    minLat = Math.min(minLat, p.lat)
    maxLat = Math.max(maxLat, p.lat)
    minLng = Math.min(minLng, p.lng)
    maxLng = Math.max(maxLng, p.lng)
  }
  const spanLat = maxLat - minLat
  const spanLng = maxLng - minLng
  if (pts.length === 1 || (spanLat === 0 && spanLng === 0)) {
    return { polyline: '', showSingle: true, singleX: ROUTE_WIDTH / 2, singleY: ROUTE_HEIGHT / 2 }
  }
  const usableW = ROUTE_WIDTH - ROUTE_PADDING * 2
  const usableH = ROUTE_HEIGHT - ROUTE_PADDING * 2
  const scale = Math.min(
    spanLng > 0 ? usableW / spanLng : Number.POSITIVE_INFINITY,
    spanLat > 0 ? usableH / spanLat : Number.POSITIVE_INFINITY,
  )
  const offsetX = ROUTE_PADDING + (usableW - spanLng * scale) / 2
  const offsetY = ROUTE_PADDING + (usableH - spanLat * scale) / 2
  const polyline = pts.map((p) => {
    const x = offsetX + (p.lng - minLng) * scale
    const y = offsetY + (maxLat - p.lat) * scale
    return `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}`
  }).join(' ')
  return { polyline, showSingle: false, singleX: 0, singleY: 0 }
})

function formatDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '--'
  const s = Math.round(totalSeconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return `${h} 小时 ${m} 分 ${sec} 秒`
  if (m > 0) return `${m} 分 ${sec} 秒`
  return `${sec} 秒`
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '--'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '--'
  return d.toLocaleString('zh-CN', { hour12: false })
}

function formatEle(value: number | null): string {
  return value == null ? '--' : value.toFixed(1)
}

// ==================== requestId 生命周期（页面内部管理，不再暴露手工输入） ====================

function newRequestId(): string {
  return `demo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function ensureRequestId(): string {
  // 未收到确定结果（成功/3004）前复用同一 requestId；缺失时才生成
  if (!requestId.value || !requestId.value.trim()) requestId.value = newRequestId()
  return requestId.value
}

/**
 * 装载一批轨迹点（内置样例/导入 GPX 共用）：同步推导字段、诊断计数与重复活动提示。
 * 不触碰 requestId：切换文件/重新导入未提交前复用当前编号；未知结果的请求继续保留原编号。
 */
function applyTrack(next: TrackPointDTO[], missing = 0, invalid = 0) {
  points.value = next
  missingTimeCount.value = missing
  invalidTimeCount.value = invalid
  const analysis = analyzeTrack(next, { missingTimeCount: missing, invalidTimeCount: invalid })
  if (next.length > 0) {
    const first = next[0]
    const last = next[next.length - 1]
    startTime.value = isoFromTs(first.ts)
    endTime.value = isoFromTs(last.ts)
    duration.value = Math.max(0, Math.floor((last.ts - first.ts) / 1000))
    distance.value = analysis.distanceKm
  } else {
    startTime.value = ''
    endTime.value = ''
    duration.value = 0
    distance.value = 0
  }
  // 新导入视为新一轮导入：清除旧成功结果/错误；解除重复提示抑制，让相同活动立即显示重复定位
  submitResult.value = null
  submitError.value = ''
  submitErrorHint.value = ''
  duplicateSuppressedKey.value = null
}

function loadSample() {
  applyTrack(JSON.parse(JSON.stringify(SAMPLE_TRACK_POINTS)) as TrackPointDTO[], 0, 0)
}

function clearPoints() {
  applyTrack([], 0, 0)
}

/** TASK-245 B28：导入本地 .gpx 文件 → parseGpxDetailed 解析填充 points + 同步诊断计数与推导字段 */
function onImportGpx(file: File): boolean {
  if (!file || !/\.gpx$/i.test(file.name)) {
    message.warning('请选择 .gpx 文件')
    return false
  }
  const reader = new FileReader()
  reader.onload = () => {
    const xml = String(reader.result || '')
    try {
      const diagnostics = parseGpxDetailed(xml)
      applyTrack(diagnostics.points, diagnostics.missingTimeCount, diagnostics.invalidTimeCount)
      message.success(`已从 ${file.name} 导入 ${diagnostics.points.length} 个轨迹点`)
    } catch (e: any) {
      message.error(`GPX 解析失败：${e?.message || '格式错误'}`)
      // 解析失败不清空已有轨迹，保留原导入/样例数据
    }
  }
  reader.onerror = () => message.error('读取文件失败')
  reader.readAsText(file)
  // 返回 false 阻止 a-upload 默认上传
  return false
}

/** 毫秒 ts → "YYYY-MM-DDTHH:mm:ss"（UTC 墙钟，与服务端推导同口径） */
function isoFromTs(ts: number): string {
  const d = new Date(ts)
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  const ss = String(d.getUTCSeconds()).padStart(2, '0')
  return `${d.getUTCFullYear()}-${mm}-${dd}T${hh}:${mi}:${ss}`
}

// ==================== 提交（requestId 幂等 + 活动指纹重复定位） ====================

async function onSubmit() {
  if (submitting.value) return
  submitting.value = true
  submitError.value = ''
  submitErrorHint.value = ''
  submitResult.value = null
  const request = ensureRequestId()
  try {
    const dto = {
      requestId: request,
      sportType: sportType.value,
      visibility: visibility.value,
      // TASK-234：带齐推导字段，服务端不再因缺失而留 NULL 破窗
      startTime: startTime.value || undefined,
      endTime: endTime.value || undefined,
      distance: distance.value || undefined,
      duration: duration.value || undefined,
      points: points.value,
    } as RecordSubmitDTO
    const res = await submitRecord(dto)
    submitResult.value = res.data
    // 收到确定成功响应：清空 requestId，下一次提交自动生成新编号，让后端按活动指纹识别重复
    requestId.value = ''
    if (res.data?.recordId) {
      saveToSession(res.data.recordId, false)
      rememberSubmission(currentActivityKey.value, res.data.recordId)
    }
  } catch (e: any) {
    if (e.code === 3004) {
      // 3004 是确定结果（重复记录，服务端已定位原记录）：同上清空 requestId 供下次提交重新生成
      requestId.value = ''
      const data = e.data as RecordSubmitResultDTO | undefined
      if (data && data.recordId != null) {
        submitResult.value = { ...data, duplicated: true }
        saveToSession(data.recordId, false)
        rememberSubmission(currentActivityKey.value, data.recordId)
      } else {
        submitError.value = '重复记录：已定位原记录，但服务端未返回记录信息'
        submitErrorHint.value = '请到「我的记录」或记录详情中查看原记录；下次提交会自动生成新的 requestId。'
      }
    } else if (e.code === 3008) {
      // 内容冲突：同一 requestId 已用于不同内容；提示冲突并轮换编号后重试
      submitError.value = '内容冲突（3008）：该请求编号已用于不同的运动记录，已自动更换 requestId。'
      submitErrorHint.value = '请确认本次提交内容后重试。上一次请求已被用于另一条记录，系统不会把它当作本次提交结果。'
      requestId.value = newRequestId()
    } else {
      // 网络错误/超时/5xx 等未知结果：保留同一 requestId，直接重试即安全（服务端幂等）
      submitError.value = e.code ? `[${e.code}] ${e.message}` : (e.message || '提交失败')
      submitErrorHint.value = '网络错误/超时/5xx 等未知结果：页面会保留本次提交编号（requestId），直接再次点击「提交记录」重试即可（服务端幂等，不会重复）。重新选择文件或重新导入不会轮换该编号。'
    }
  } finally {
    submitting.value = false
  }
}

// ==================== 上次成功活动签名（sessionStorage） ====================

const LAST_SUBMISSION_KEY = 'sports_last_activity_submission'

function rememberSubmission(key: string, recordId: number) {
  lastSubmission.value = { key, recordId }
  // 本次提交的结果 alert 已展示原记录，避免预览区同时重复提示；再次导入时 applyTrack 会解除抑制
  duplicateSuppressedKey.value = key
  try { sessionStorage.setItem(LAST_SUBMISSION_KEY, JSON.stringify(lastSubmission.value)) } catch {}
}

function loadLastSubmission() {
  try {
    const raw = sessionStorage.getItem(LAST_SUBMISSION_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.key === 'string' && typeof parsed.recordId === 'number') {
      lastSubmission.value = { key: parsed.key, recordId: parsed.recordId }
    }
  } catch {}
}

// ==================== 本会话记录（sessionStorage） ====================

const SESSION_KEY = 'sports_record_ids'
const USERID_KEY = 'sports_my_user_id'

function loadSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY)
    sessionRecords.value = raw ? JSON.parse(raw) : []
    const uidRaw = sessionStorage.getItem(USERID_KEY)
    if (uidRaw) myUserId.value = Number(uidRaw)
  } catch {}
}

function saveToSession(id: number, showAlert = true) {
  if (!sessionRecords.value.includes(id)) {
    sessionRecords.value.unshift(id)
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(sessionRecords.value)) } catch {}
  }
  if (showAlert) {
    // simple notice
    console.log('saved', id)
  }
}

function removeFromSession(id: number) {
  sessionRecords.value = sessionRecords.value.filter((x) => x !== id)
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(sessionRecords.value)) } catch {}
}

function goToVerdict(id: number) {
  router.push({ path: '/verdict', query: { id: String(id) } })
}

function goToRecordDetail(id: number | null | undefined) {
  if (id == null) return
  router.push({ path: '/record-detail', query: { id: String(id) } })
}

async function fetchMyUserId(recordId: number) {
  try {
    const res = await getRecordPoints(recordId, 1, 1)
    const first = res.data?.records?.[0]
    if (first?.userId) {
      myUserId.value = first.userId
      sessionStorage.setItem(USERID_KEY, String(first.userId))
      alert(`提取到 myUserId: ${first.userId} (已存 session)`)
    } else {
      alert('未取到 userId (点可能未落或分页)')
    }
  } catch (e: any) {
    alert('提取失败: ' + (e.message || e.code))
  }
}

onMounted(() => {
  ensureRequestId()
  loadLastSubmission()
  loadSession()
  // 挂载自动加载内置 10 点样例，并展示路线/摘要/警告与（命中时）重复活动提示
  loadSample()
})
</script>
