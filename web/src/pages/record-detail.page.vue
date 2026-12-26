<template>
  <div class="max-w-4xl mx-auto">
    <a-card title="记录轨迹查看（SVG 投影）" class="mb-4">
      <p class="text-gray-600 mb-4">
        GET /record/api/records/{id}/points（分页 size=500，超 500 点自动循环拉取至全量，上限 20000 点）。归属由服务端校验（auth 开启时本人记录才可查，
        非本人 → 403/1002 权限错误态）。轨迹用局部等距等比投影（cos 纬度修正）到 SVG viewBox（非真实地图，仅示意形状）。
      </p>

      <div class="flex gap-2 mb-4">
        <a-input v-model:value="recordId" placeholder="recordId" style="width:180px" />
        <!-- 加载期间允许输入另一记录并立即切换；旧请求由 loadSeq 丢弃，避免按钮 loading 吞掉切换点击。 -->
        <a-button type="primary" @click="load">加载轨迹</a-button>
      </div>

      <a-alert
        v-if="!recordId"
        type="info"
        message="从首页「最近记录」的「查看轨迹」链接进入，或在此输入 recordId 后加载。"
      />

      <template v-if="activeRecordId">
        <RecordFlowSteps v-if="verifyResult || detail" :steps="recordFlowSteps" />

        <!-- 运动判定与榜单贡献是两个独立事实，分开展示，避免把“通过”误读成“已入榜” -->
        <a-card size="small" title="运动判定" class="mb-4">
          <template #extra>
            <router-link :to="{ path: '/verdict', query: { id: activeRecordId } }" class="text-blue-600 text-sm hover:underline">
              查看申诉与终判
            </router-link>
          </template>
          <template v-if="verifyResult">
            <div class="flex flex-wrap items-center gap-2">
              <a-tag :color="verdictColor">{{ verdictLabel }}</a-tag>
              <span class="text-xs text-gray-500">记录 #{{ verifyResult.recordId }}</span>
              <span v-if="verifyResult.score != null" class="text-xs text-gray-500">评分 {{ verifyResult.score }}</span>
              <span v-if="verifyResult.checkedAt" class="text-xs text-gray-500">
                判定时间 {{ verifyResult.checkedAt.replace('T', ' ').slice(0, 19) }}
              </span>
            </div>
            <p v-if="overturned" class="mt-2 text-sm text-green-700">
              初判为“未通过”，经申诉终审已改判通过；以下保留初判原因，便于核对。
            </p>
            <div v-if="initialBusinessReasonLabel" class="mt-3" data-testid="initial-business-reason">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-sm font-medium">初判业务原因</span>
                <a-tag :color="initialBusinessReasonTone">{{ initialBusinessReasonLabel }}</a-tag>
              </div>
              <p class="mt-1 text-xs text-gray-600">{{ initialBusinessReasonNote }}</p>
            </div>
            <div v-if="decisionReasons.length" class="mt-3">
              <div class="text-sm font-medium mb-1">初判规则明细</div>
              <ul class="space-y-2">
                <li v-for="reason in decisionReasons" :key="`${reason.rule}-${reason.level}`" class="text-sm">
                  <span class="font-medium">{{ reason.title }}</span>
                  <span v-if="reason.occurrences > 1" class="text-xs text-gray-500">（{{ reason.occurrences }} 处）</span>
                  <div class="text-gray-600">{{ reason.detail }}</div>
                </li>
              </ul>
            </div>
            <p v-else-if="verifyResult.verdict === 1 && !overturned && !initialBusinessReasonLabel" class="mt-3 text-sm text-green-700">
              未发现导致拒绝的判定原因。
            </p>
            <a-alert v-if="verifyResult.verdict === 2" type="warning" show-icon class="mt-3">
              <template #message>
                未通过校验？<a class="text-blue-600 underline" @click="goAppeal">查看判定原因并提交申诉</a>
              </template>
            </a-alert>
          </template>
          <a-alert v-else type="warning" message="运动判定暂不可查，请稍后重新查询。" />
        </a-card>

        <a-card size="small" title="榜单贡献" class="mb-4">
          <template #extra>
            <a-button size="small" :loading="detailRefreshing" @click="refreshLifecycle">重新查询</a-button>
          </template>
          <template v-if="contribution">
            <div class="flex flex-wrap items-center gap-2">
              <a-tag :color="contributionTagColor(contribution.state)">{{ contribution.label }}</a-tag>
              <span class="text-sm text-gray-700">{{ contribution.message }}</span>
            </div>
            <p v-if="contribution.distance != null" class="mt-2 text-sm text-gray-600">
              贡献里程：{{ Number(contribution.distance).toFixed(2) }} km
            </p>
            <p v-if="contribution.settledAt" class="text-sm text-gray-600">
              结算时间：{{ contribution.settledAt.replace('T', ' ').slice(0, 19) }}
            </p>
            <p v-if="contribution.retryable" class="mt-1 text-xs text-gray-500">
              榜单状态可能仍在同步，可稍后点击“重新查询”。
            </p>
          </template>
          <a-alert v-else-if="detailRefreshing || loading" type="info" message="正在查询榜单贡献…" />
          <a-alert v-else type="warning" message="榜单贡献暂不可查，请稍后重试。" />
        </a-card>
      </template>
      <a-alert v-if="summaryDegraded" type="warning" class="mb-4" message="记录摘要不可用（仅展示轨迹）。" />

      <!-- 运动指标卡片（TASK-245 B22）：类型/里程/时长/配速 + 可见性原地切换（仅本人可编辑） -->
      <a-card v-if="detail" size="small" class="mb-4" title="运动指标">
        <div class="grid grid-cols-2 md:grid-cols-5 gap-4">
          <div>
            <div class="text-xs text-gray-500">运动类型</div>
            <div class="font-medium">{{ sportTypeLabel(detail.sportType) }}</div>
          </div>
          <div>
            <div class="text-xs text-gray-500">申报里程</div>
            <div class="font-medium">{{ submittedDistanceLabel }}</div>
          </div>
          <div>
            <div class="text-xs text-gray-500">核定里程</div>
            <div class="font-medium">{{ verifiedDistanceLabel }}</div>
          </div>
          <div>
            <div class="text-xs text-gray-500">耗时</div>
            <div class="font-medium">{{ durationLabel }}</div>
          </div>
          <div>
            <div class="text-xs text-gray-500">申报平均配速</div>
            <div class="font-medium">{{ paceLabel }}</div>
          </div>
        </div>
        <p v-if="detail.verifiedDurationSeconds != null && detail.validCoverageRatio != null" class="mt-3 text-sm text-gray-600">
          核定时长 {{ detail.verifiedDurationSeconds }} 秒 · 有效采样时间覆盖 {{ Math.round(detail.validCoverageRatio * 100) }}%
        </p>
        <div class="mt-3 flex items-center gap-2">
          <span class="text-xs text-gray-500">可见性：</span>
          <a-select
            :value="detail.visibility"
            style="width: 140px"
            size="small"
            :loading="visUpdating"
            :options="visibilityOptions"
            @change="onVisibilityChange"
          />
          <span class="text-xs text-gray-400">选择后即时保存（仅本人可改，越权由服务端 403 拦截）。</span>
          <a-alert v-if="visError" type="error" :message="visError" class="ml-2 text-xs" banner />
        </div>
      </a-card>

      <a-spin :spinning="loading">
        <a-alert v-if="permError" type="error" :message="permErrorMsg" />
        <a-alert v-else-if="loadError" type="error" :message="loadError" />
        <div v-else-if="activeRecordId && !loading && points.length === 0" class="text-gray-500 py-6 text-center">
          该记录没有轨迹点（空态）。
        </div>

        <svg
          v-else-if="points.length"
          :viewBox="`0 0 ${W} ${H}`"
          class="w-full border border-gray-200 rounded"
          style="max-height:480px"
          role="img"
          aria-label="轨迹投影示意图"
        >
          <polyline
            v-if="points.length > 1"
            :points="polylinePoints"
            fill="none"
            stroke="#1677ff"
            stroke-width="2"
          />
          <circle
            v-for="(p, i) in projected"
            :key="i"
            :cx="p.x"
            :cy="p.y"
            :r="i === 0 || i === projected.length - 1 ? 5 : 3"
            :fill="i === 0 ? '#52c41a' : i === projected.length - 1 ? '#ff4d4f' : '#1677ff'"
          >
            <title>{{ pointTitle(validPoints[i]) }}</title>
          </circle>
        </svg>
      </a-spin>

      <p v-if="points.length" class="mt-2 text-xs text-gray-500">
        共 {{ points.length }} 个轨迹点（完整加载）；起点绿、终点红，其余点为蓝，悬停查看 seq/speed/ts。
        坐标经局部等距等比投影（cos 纬度修正），固定留边，非真实地理底图。
      </p>

      <div v-if="points.length" class="mt-2 flex items-center gap-2">
        <a-tooltip :title="likeTip">
          <a-button
            size="small"
            :type="likeInfo?.liked ? 'primary' : 'default'"
            :disabled="likeDisabled"
            :loading="likeLoading"
            @click="toggleLike"
          >
            {{ likeLabel }}
          </a-button>
        </a-tooltip>
        <a-button size="small" @click="exportGpx">导出 GPX</a-button>
      </div>

      <!-- 智能纠偏对比双图层（TASK-274）：灰色虚线原始轨迹 vs 青色实线吸附中线同屏叠加 -->
      <div v-if="points.length" class="mt-4">
        <div class="flex flex-wrap items-center gap-3 mb-2">
          <span class="text-sm font-medium">🤖 智能纠偏 (Track Correction)</span>
          <a-switch v-model:checked="showOriginal" size="small" />
          <span class="text-xs text-gray-500">显示原始对比</span>
        </div>
        <a-spin :spinning="compareLoading">
          <a-alert v-if="compareError" type="warning" :message="compareError" />
          <template v-else-if="comparison">
            <!-- 徽标卡片：算法价值外显 -->
            <div class="inline-flex flex-wrap items-center gap-2 border border-cyan-200 bg-cyan-50/60 rounded px-3 py-2 mb-2 text-sm">
              <span class="font-medium text-cyan-700">
                🤖 智能纠偏：已校正 {{ comparison.correctedCount }} 处漂移点，路网吸附率 {{ matchedRatioPct }}%
              </span>
              <a-tag color="blue">平均偏离 {{ comparison.avgOffRoadDistance }}m</a-tag>
              <a-tag color="orange">最大偏离 {{ comparison.maxOffRoadDistance }}m</a-tag>
              <a-tag>采样 {{ comparison.totalPoints }} 点</a-tag>
            </div>
            <svg
              :viewBox="`0 0 ${W} ${H}`"
              class="w-full border border-gray-200 rounded"
              style="max-height:420px"
              role="img"
              aria-label="纠偏对比双图层示意"
            >
              <polyline
                v-if="showOriginal && projected.length > 1"
                :points="polylinePoints"
                fill="none"
                stroke="#8c8c8c"
                stroke-width="2"
                stroke-dasharray="4 4"
              />
              <polyline
                v-if="projectedSnapped.length > 1"
                :points="snappedPolyline"
                fill="none"
                stroke="#13c2c2"
                stroke-width="3"
              />
              <circle
                v-for="(p, i) in projectedSnapped"
                :key="i"
                :cx="p.x"
                :cy="p.y"
                :r="i === 0 || i === projectedSnapped.length - 1 ? 5 : 2"
                :fill="i === 0 ? '#52c41a' : i === projectedSnapped.length - 1 ? '#ff4d4f' : '#13c2c2'"
              />
            </svg>
            <p class="mt-1 text-xs text-gray-500">
              灰色虚线=原始 GPS 采样轨迹，青色实线=PostGIS 路网中线吸附结果（垂距投影纠偏）；
              绿点起点、红点终点，两图层共用同一投影框。
            </p>
          </template>
        </a-spin>
      </div>

      <!-- 动态回放控制器 Track Player（TASK-274）：播放/暂停/倍速/时间滑块 + 小人循迹 + 浮动配速气泡 -->
      <div v-if="projectedSnapped.length > 1" class="mt-4 border border-gray-200 rounded p-3">
        <div class="text-sm font-medium mb-2">🎬 轨迹回放 (Track Player)</div>
        <svg
          :viewBox="`0 0 ${W} ${H}`"
          class="w-full border border-gray-100 rounded bg-gray-50/50"
          style="max-height:360px"
          role="img"
          aria-label="轨迹动态回放示意"
        >
          <polyline
            v-if="projectedSnapped.length > 1"
            :points="snappedPolyline"
            fill="none"
            stroke="#d9d9d9"
            stroke-width="2"
          />
          <polyline
            v-if="playedPolyline"
            :points="playedPolyline"
            fill="none"
            stroke="#13c2c2"
            stroke-width="3"
          />
          <g v-if="playerPos" :transform="`translate(${playerPos.x}, ${playerPos.y})`">
            <rect x="-44" y="-64" width="88" height="22" rx="6" fill="#ffffff" stroke="#13c2c2" />
            <text x="0" y="-48" text-anchor="middle" font-size="11" fill="#0e7a7a">
              {{ playerClock }} · {{ playerPaceText }}
            </text>
            <text x="0" y="6" text-anchor="middle" font-size="16">🏃</text>
          </g>
        </svg>
        <div class="flex flex-wrap items-center gap-3 mt-2">
          <a-button size="small" type="primary" @click="togglePlay">
            {{ playing ? '⏸ 暂停' : '▶ 播放' }}
          </a-button>
          <a-radio-group v-model:value="playSpeed" size="small">
            <a-radio-button :value="1">1x</a-radio-button>
            <a-radio-button :value="2">2x</a-radio-button>
            <a-radio-button :value="4">4x</a-radio-button>
          </a-radio-group>
          <a-slider
            v-model:value="progressPct"
            class="flex-1"
            style="min-width:160px"
            :min="0"
            :max="1000"
            :disabled="playerTotalMs <= 0"
            @change="onSeek"
          />
          <span class="text-xs text-gray-500">{{ Math.round(progressPct / 10) }}%</span>
        </div>
        <p class="mt-1 text-xs text-gray-500">
          小人沿纠偏中线按时间轴平滑循迹，气泡实时显示当前时刻与瞬时配速（速度缺失时显示 --）；
          播完自动停在终点，可拖动滑块回跳或切换倍速。
        </p>
      </div>

      <!-- 配速趋势（纯前端，TASK-219：复用已拉取 points；X=累计 km、Y=配速秒/公里倒置快在上；停顿断线） -->
      <div v-if="paceSectionVisible" class="mt-4">
        <div class="mb-1 text-sm font-medium">配速趋势</div>
        <svg
          :viewBox="`0 0 ${PW} ${PH}`"
          class="w-full border border-gray-200 rounded"
          style="max-height:240px"
          role="img"
          aria-label="配速趋势示意图"
        >
          <polyline
            v-for="(seg, si) in paceSegments"
            :key="si"
            :points="seg"
            fill="none"
            stroke="#1677ff"
            stroke-width="2"
          />
          <circle v-for="(g, i) in paceDisplay" :key="i" :cx="g.x" :cy="g.y" :r="3" fill="#1677ff">
            <title>{{ paceTitle(g) }}</title>
          </circle>
          <text :x="PW - 8" :y="16" text-anchor="end" font-size="12" fill="#888">
            快 {{ formatPace(paceMinMax.min) }}
          </text>
          <text :x="PW - 8" :y="PH - 10" text-anchor="end" font-size="12" fill="#888">
            慢 {{ formatPace(paceMinMax.max) }}
          </text>
          <text :x="8" :y="PH - 10" font-size="12" fill="#888">0</text>
          <text :x="PW - 8" :y="PH - 10" text-anchor="end" font-size="12" fill="#888">
            {{ totalKmText }}
          </text>
        </svg>
        <p class="mt-1 text-xs text-gray-500">
          X=累计公里（haversine R=6371km 逐段累加），Y=配速秒/公里（倒置：越快越靠上）；
          停顿点（speed 缺失/为 0，或配速大于 60 分/公里）断线不连。
        </p>
      </div>

      <!-- 公里分段配速（TASK-273）：后端 /splits 切片，任一环节失败无缝降级前端本地切片 -->
      <div v-if="splits && splits.splits.length" class="mt-4">
        <div class="mb-1 text-sm font-medium">📊 公里分段配速 (Kilometer Splits)</div>
        <div class="flex flex-wrap items-center gap-3 mb-2 text-xs text-gray-600">
          <span>总里程 <b>{{ splitsTotalKm }}</b></span>
          <a-tag v-if="fastestSplit" color="green">
            ⚡ 最快 {{ fastestSplit.km }}km {{ fastestSplit.paceFormatted }} /km
          </a-tag>
          <a-tag v-if="slowestSplit" color="orange">
            🐢 最慢 {{ slowestSplit.km }}km {{ slowestSplit.paceFormatted }} /km
          </a-tag>
        </div>
        <div class="border border-gray-200 rounded p-2">
          <div v-for="s in splits.splits" :key="s.km" class="flex items-center gap-2 mb-1">
            <span class="w-16 text-xs text-gray-600 shrink-0">{{ splitLabel(s) }}</span>
            <div class="flex-1 h-3 bg-gray-100 rounded overflow-hidden">
              <div
                class="h-full rounded"
                :style="{ width: barWidthPct(s) + '%', backgroundColor: barColor(s) }"
              ></div>
            </div>
            <span class="w-20 text-xs text-gray-600 text-right shrink-0">{{ formatElapsed(s.elapsedSeconds) }}</span>
            <span class="w-16 text-xs text-gray-600 text-right shrink-0">{{ s.paceFormatted }} /km</span>
            <span class="w-20 text-xs text-gray-500 text-right shrink-0">{{ formatAvgSpeed(s.avgSpeed) }}</span>
          </div>
        </div>
        <p class="mt-1 text-xs text-gray-500">
          柱长按满公里耗时相对比例渲染（越快越长）：⚡绿=最快公里、🐢橙=最慢公里、末尾余程灰。
        </p>
      </div>

      <!-- 海拔剖面：以轨迹点的有效 ele 为唯一数据源（0 米有效；null/undefined/非有限值跳过）。
           有轨迹点但全部缺失海拔时仍保留区域并明确提示；仅 1 个有效点只显示统计，不绘制折线。 -->
      <div v-if="points.length" class="mt-4">
        <div class="mb-1 text-sm font-medium">⛰️ 海拔剖面 (Elevation Profile)</div>
        <template v-if="hasElevationData">
          <div class="flex flex-wrap items-center gap-4 mb-2 text-xs text-gray-600">
            <span>累计爬升 <b class="text-green-600">+{{ elevationTotals.gain }} m</b></span>
            <span>累计下降 <b class="text-orange-500">-{{ elevationTotals.loss }} m</b></span>
            <span>最高海拔 <b>{{ eleMinMax.max }} m</b></span>
            <span>最低海拔 <b>{{ eleMinMax.min }} m</b></span>
          </div>
          <svg
            v-if="elePoints.length > 1"
            :viewBox="`0 0 ${PW} ${PH}`"
            class="w-full border border-gray-200 rounded"
            style="max-height:200px"
            role="img"
            aria-label="海拔剖面示意图"
          >
            <polyline :points="elevationPolyline" fill="none" stroke="#52c41a" stroke-width="2" />
            <text :x="PW - 8" :y="16" text-anchor="end" font-size="12" fill="#888">{{ eleMinMax.max }} m</text>
            <text :x="PW - 8" :y="PH - 10" text-anchor="end" font-size="12" fill="#888">{{ eleMinMax.min }} m</text>
          </svg>
          <p v-if="elePoints.length < 2" class="text-xs text-gray-500">
            仅 1 个有效海拔点，累计爬升/下降为 0 m；至少 2 个有效海拔点才绘制剖面折线。
          </p>
          <p v-else class="mt-1 text-xs text-gray-500">
            X=累计公里，Y=海拔（米，高在上）；累计爬升/下降由轨迹点 ele 逐点累加，缺失点的高差跳过。
          </p>
        </template>
        <p v-else class="text-xs text-gray-400">暂无数据：该记录未包含海拔信息。</p>
      </div>

      <!-- D 的独立赛段成绩组件接入位；当前保留 C 的轨迹预览作为过渡，D 合并后替换为正式成绩组件。 -->
      <RecordSegmentEffortSlot v-if="activeRecordId" :record-id="activeRecordId" :points="points">
        <RecordSegmentResults
          :record-id="activeRecordId"
          :points="points"
          :refresh-key="detail"
        />
      </RecordSegmentEffortSlot>
    </a-card>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router/auto'
import { message } from 'ant-design-vue'
import RecordFlowSteps from '@/components/RecordFlowSteps.vue'
import RecordSegmentEffortSlot from '@/components/RecordSegmentEffortSlot.vue'
import RecordSegmentResults from '@/components/RecordSegmentResults.vue'
import {
  getRecordPoints,
  getVerifyResult,
  getRecordLike,
  likeRecord,
  unlikeRecord,
  getRecordDetail,
  updateRecordVisibility,
  getRecordSplits,
  getTrackComparison,
  type TrackPointDTO,
  type VerificationResultDTO,
  type RecordAppealDTO,
  type LikeDTO,
  type RecordDetailDTO,
  type RecordSplitsDTO,
  type KilometerSplitDTO,
  type TrackComparisonDTO,
} from '@/api/client'
import { generateGpx } from '@/utils/gpx'
import { computePaceSeries, formatPace, isDrawablePace } from '@/utils/pace'
import { computeKilometerSplits } from '@/utils/splits'
import { formatInstantPace, formatPlaybackClock, getPointAtProgress } from '@/utils/track-playback'
import {
  buildRecordFlow,
  businessReasonNote,
  businessReasonTone,
  resolveBusinessReasonLabel,
  verdictLabel as formatVerdictLabel,
} from '@/utils/record-flow'
import { hasAccessToken } from '@/utils/token'

const route = useRoute()
const router = useRouter()

const recordId = ref<string>('')
/** 只有整条记录轨迹按权限读取成功后才与 points 一起发布，避免输入框已切到 B 而页面仍展示 A。 */
const activeRecordId = ref<string>('')
let loadSeq = 0
const points = ref<TrackPointDTO[]>([])
const verifyResult = ref<VerificationResultDTO | null>(null)
const summaryDegraded = ref(false)
const loading = ref(false)
const loadError = ref('')
const permError = ref(false)

// ===== 运动指标与可见性（TASK-245 B22/B29）=====
const detail = ref<RecordDetailDTO | null>(null)
const appeal = ref<RecordAppealDTO | null>(null)
const visUpdating = ref(false)
const visError = ref('')
const detailRefreshing = ref(false)
/** 可见性中文名（供回读展示与下拉选项文本复用） */
const visibilityOptions = [
  { value: 0, label: '公开' },
  { value: 1, label: '好友可见' },
  { value: 2, label: '仅自己' },
]

function sportTypeLabel(code: number): string {
  const m: Record<number, string> = { 1: '🏃 跑步', 2: '🚴 骑行', 3: '🚶 健走' }
  return m[code] || `UNKNOWN(${code})`
}

const submittedDistanceLabel = computed(() => {
  const d = detail.value?.distance
  return d == null ? '—' : `${Number(d).toFixed(2)} km`
})

const verifiedDistanceLabel = computed(() => {
  const d = detail.value?.verifiedDistanceKm
  return d == null ? '暂无核定值' : `${Number(d).toFixed(2)} km`
})

const durationLabel = computed(() => {
  const s = detail.value?.duration
  if (s == null) return '—'
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return `${h}时${m}分${sec}秒`
  if (m > 0) return `${m}分${sec}秒`
  return `${sec}秒`
})

const paceLabel = computed(() => {
  const d = detail.value?.distance
  const s = detail.value?.duration
  if (d == null || !s || Number(d) <= 0) return '—'
  const minPerKm = s / 60 / Number(d)
  const min = Math.floor(minPerKm)
  const sec = Math.round((minPerKm - min) * 60)
  return `${min}'${String(sec).padStart(2, '0')}" /km`
})

/** 加载详情 + 并发拉取判定/点赞态（与 TASK-236 同 Side-effect 组织） */
async function loadDetail(targetId = activeRecordId.value, expectedSeq = loadSeq) {
  if (!targetId || activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
  detailRefreshing.value = true
  try {
    const res = await getRecordDetail(targetId)
    if (activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
    detail.value = res.data
    if (res.data.verificationResult) {
      verifyResult.value = res.data.verificationResult
      summaryDegraded.value = false
    }
    appeal.value = res.data.appeal || null
  } catch (e: any) {
    if (activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
    // 详情失败仅降级为「仅展示轨迹」（归属 403 已由 permError 兜底，不重复展示）
    detail.value = null
    appeal.value = null
  } finally {
    if (activeRecordId.value === targetId && expectedSeq === loadSeq) detailRefreshing.value = false
  }
}

/** 原地切换可见性（TASK-245 B22/B29）：下拉 change 即保存，失败回滚并提示 */
async function onVisibilityChange(value: number) {
  const targetId = activeRecordId.value
  const expectedSeq = loadSeq
  if (!targetId || visUpdating.value || !detail.value) return
  const prev = detail.value.visibility
  visUpdating.value = true
  visError.value = ''
  detail.value.visibility = value
  try {
    const res = await updateRecordVisibility(targetId, value)
    if (activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
    detail.value = res.data
    // 可见性改为私密/好友后，重新读取贡献账本以展示“已撤回”（或撤回处理中）。
    await loadDetail(targetId, expectedSeq)
  } catch (e: any) {
    if (activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
    detail.value.visibility = prev
    visError.value =
      e.code === 1002 || e.status === 403
        ? '越权：仅本人可修改可见性'
        : (e.code ? `[${e.code}] ${e.message}` : (e.message || '修改可见性失败'))
  } finally {
    if (expectedSeq === loadSeq) visUpdating.value = false
  }
}

// ===== 点赞交互（TASK-236）：加载时并发调取点赞态，失败静默降级；点击一键切换 =====
const likeInfo = ref<LikeDTO | null>(null)
const likeLoading = ref(false)

const loggedIn = computed(() => hasAccessToken())

/** 防呆：未登录置灰；verdict 已知且非 PASSED 时置灰（verdict=1 覆盖 通过/复审通过 记录） */
const likeDisabled = computed(() => {
  if (!loggedIn.value) return true
  const v = verifyResult.value
  return v !== null && v.verdict !== 1
})

const likeTip = computed(() => {
  if (!loggedIn.value) return '请先登录'
  if (verifyResult.value !== null && verifyResult.value.verdict !== 1) return '未通过校验的记录不可点赞'
  return ''
})

const likeLabel = computed(() => {
  if (!likeInfo.value) return '赞 …'
  return likeInfo.value.liked ? `已赞 (${likeInfo.value.likeCount})` : `赞 (${likeInfo.value.likeCount})`
})

// 固定 viewBox 与留边；局部等距投影：cos(avgLat) 修正经度地面跨度，统一缩放保持真实纵横比。
const W = 800
const H = 400
const PAD = 16

const permErrorMsg = '无权查看该记录轨迹（服务端归属校验为权威，前端不绕过、不做本地身份判断）。'

const verdictLabel = computed(() => formatVerdictLabel(verifyResult.value?.verdict))
const verdictColor = computed(() => {
  const v = verifyResult.value?.verdict
  return v === 1 ? 'green' : v === 2 ? 'red' : 'blue'
})
const contribution = computed(() => detail.value?.leaderboardContribution || null)
const decisionReasons = computed(() => verifyResult.value?.decisionReasons || [])
const initialBusinessReasonLabel = computed(() => resolveBusinessReasonLabel(
  verifyResult.value?.businessReasonCode,
  verifyResult.value?.businessReasonLabel,
))
const initialBusinessReasonTone = computed(() => businessReasonTone(verifyResult.value?.businessReasonCode))
const initialBusinessReasonNote = computed(() => businessReasonNote(verifyResult.value?.businessReasonCode))
const overturned = computed(() => verifyResult.value?.initialVerdict === 2 && verifyResult.value?.verdict === 1)
const recordFlowSteps = computed(() => buildRecordFlow({
  verdict: verifyResult.value?.verdict,
  initialVerdict: verifyResult.value?.initialVerdict,
  appealStatus: appeal.value?.status,
  contributionState: contribution.value?.state,
  businessReasonCode: verifyResult.value?.businessReasonCode,
  businessReasonLabel: verifyResult.value?.businessReasonLabel,
}))

function contributionTagColor(state: string): string {
  if (state === 'CREDITED') return 'green'
  if (state === 'PENDING_CREDIT' || state === 'WITHDRAWING' || state === 'SYNCING') return 'blue'
  if (state === 'WITHDRAWN' || state === 'UNAVAILABLE') return 'red'
  return 'default'
}

async function refreshLifecycle() {
  await loadDetail(activeRecordId.value, loadSeq)
}

/** 拒绝申诉引导（TASK-237）：一键带参跳转 /verdict（与首页操作列同范式，query.id 供 verdict 页装载） */
function goAppeal() {
  router.push({ path: '/verdict', query: { id: activeRecordId.value || recordId.value } })
}

/** 有效数值坐标点集（几何投影与悬停标题共用，过滤非法 lat/lng） */
const validPoints = computed(() =>
  points.value.filter((p) => Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))),
)

/**
 * 局部等距等比投影（TASK-238）：cos(avgLat) 修正经度每度地面宽度（纬度 1°≈111km、
 * 经度 1°随纬度余弦缩小），统一缩放比 min(innerW/spanX, innerH/spanY) 居中等比渲染，
 * 消除正方形路线压扁、圆形操场压成椭圆的几何拉伸变形。
 * 退化：无有效点返回空数组；全部同坐标（span≈0）时全部居中映射。
 */
const projected = computed(() => {
  const pts = validPoints.value.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) }))
  if (!pts.length) return [] as { x: number; y: number }[]
  const minLat = Math.min(...pts.map((v) => v.lat))
  const maxLat = Math.max(...pts.map((v) => v.lat))
  const minLng = Math.min(...pts.map((v) => v.lng))
  const maxLng = Math.max(...pts.map((v) => v.lng))
  const avgLat = (minLat + maxLat) / 2
  const cosLat = Math.cos((avgLat * Math.PI) / 180)
  const spanX = (maxLng - minLng) * cosLat
  const spanY = maxLat - minLat
  const innerW = W - PAD * 2
  const innerH = H - PAD * 2
  // 退化：所有点同坐标 → 全部居中映射
  if (spanX <= 1e-9 && spanY <= 1e-9) {
    const cx = PAD + innerW / 2
    const cy = H - PAD - innerH / 2
    return pts.map(() => ({ x: cx, y: cy }))
  }
  const scaleX = spanX > 1e-9 ? innerW / spanX : 0
  const scaleY = spanY > 1e-9 ? innerH / spanY : 0
  const scale = spanX > 1e-9 && spanY > 1e-9 ? Math.min(scaleX, scaleY) : (scaleX || scaleY)
  const drawW = spanX * scale
  const drawH = spanY * scale
  const offsetX = PAD + (innerW - drawW) / 2
  const offsetY = PAD + (innerH - drawH) / 2
  return pts.map((v) => {
    const px = (v.lng - minLng) * cosLat
    const py = v.lat - minLat
    return {
      x: Number((offsetX + px * scale).toFixed(2)),
      y: Number((H - offsetY - py * scale).toFixed(2)),
    }
  })
})

const polylinePoints = computed(() => projected.value.map((p) => `${p.x},${p.y}`).join(' '))

function pointTitle(p: TrackPointDTO): string {
  const speed = p.speed === undefined || p.speed === null ? '-' : p.speed
  return `seq=${p.seq} speed=${speed} ts=${p.ts}`
}

// ===== 智能纠偏对比双图层（TASK-274 方向一） =====
const comparison = ref<TrackComparisonDTO | null>(null)
const compareLoading = ref(false)
const compareError = ref('')
const showOriginal = ref(true)

const matchedRatioPct = computed(() =>
  comparison.value ? Math.round(comparison.value.matchedRatio * 1000) / 10 : 0,
)

/** 轨迹加载后异步调取纠偏对比（POST /mapmatch/match/compare）；失败降级为仅原始轨迹，不阻断主渲染 */
async function loadComparison(targetId = activeRecordId.value, expectedSeq = loadSeq) {
  if (!targetId || activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
  comparison.value = null
  compareError.value = ''
  resetPlayback()
  const snapshot = points.value
  if (!snapshot.length) return
  compareLoading.value = true
  try {
    const res = await getTrackComparison(
      snapshot.map((p) => ({ seq: p.seq, lat: Number(p.lat), lng: Number(p.lng), ts: p.ts })),
    )
    if (activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
    comparison.value = res.data
  } catch {
    if (activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
    compareError.value = '纠偏对比服务暂不可用，已降级为仅原始轨迹展示。'
  } finally {
    if (activeRecordId.value === targetId && expectedSeq === loadSeq) compareLoading.value = false
  }
}

/**
 * 与主轨迹 SVG 同帧的投影器（同一 validPoints bbox / cos 纬度修正 / 等比缩放 /
 * 居中留边，算法与 projected computed 逐字一致），供吸附中线与回放器共用坐标框。
 */
const snapProjector = computed(() => {
  const pts = validPoints.value.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) }))
  if (!pts.length) return () => ({ x: W / 2, y: H / 2 })
  const minLat = Math.min(...pts.map((v) => v.lat))
  const maxLat = Math.max(...pts.map((v) => v.lat))
  const minLng = Math.min(...pts.map((v) => v.lng))
  const maxLng = Math.max(...pts.map((v) => v.lng))
  const avgLat = (minLat + maxLat) / 2
  const cosLat = Math.cos((avgLat * Math.PI) / 180)
  const spanX = (maxLng - minLng) * cosLat
  const spanY = maxLat - minLat
  const innerW = W - PAD * 2
  const innerH = H - PAD * 2
  if (spanX <= 1e-9 && spanY <= 1e-9) {
    const cx = PAD + innerW / 2
    const cy = H - PAD - innerH / 2
    return () => ({ x: cx, y: cy })
  }
  const scaleX = spanX > 1e-9 ? innerW / spanX : 0
  const scaleY = spanY > 1e-9 ? innerH / spanY : 0
  const scale = spanX > 1e-9 && spanY > 1e-9 ? Math.min(scaleX, scaleY) : (scaleX || scaleY)
  const drawW = spanX * scale
  const drawH = spanY * scale
  const offsetX = PAD + (innerW - drawW) / 2
  const offsetY = PAD + (innerH - drawH) / 2
  return (lat: number, lng: number) => ({
    x: Number((offsetX + (lng - minLng) * cosLat * scale).toFixed(2)),
    y: Number((H - offsetY - (lat - minLat) * scale).toFixed(2)),
  })
})

/** 吸附中线点列（过滤非法坐标），投影到与主轨迹同帧的 SVG 坐标 */
const projectedSnapped = computed(() => {
  const snapped = comparison.value?.snappedPoints || []
  const projector = snapProjector.value
  return snapped
    .filter((p) => Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
    .map((p) => projector(Number(p.lat), Number(p.lng)))
})

const snappedPolyline = computed(() =>
  projectedSnapped.value.map((p) => `${p.x},${p.y}`).join(' '),
)

// ===== 动态回放控制器（Track Player，TASK-274） =====
const playing = ref(false)
const playSpeed = ref<1 | 2 | 4>(1)
/** 进度滑块（0..1000 归一，避免 a-slider 小数步进抖动） */
const progressPct = ref(0)
const playerElapsedMs = ref(0)
let rafId = 0
let lastTick = 0

/** 回放时间轴总长（毫秒）：优先吸附点列首末 ts，回退原始轨迹 */
const playerTotalMs = computed(() => {
  const snapped = comparison.value?.snappedPoints || []
  const first = snapped[0]?.ts
  const last = snapped[snapped.length - 1]?.ts
  if (first != null && last != null && last > first) return last - first
  const pts = validPoints.value
  if (pts.length > 1 && pts[0].ts != null) {
    const t0 = pts[0].ts
    const t1 = pts[pts.length - 1].ts
    if (t1 > t0) return t1 - t0
  }
  return 0
})

/** 回放进度 0..1 */
const playerProgress = computed(() =>
  playerTotalMs.value > 0 ? playerElapsedMs.value / playerTotalMs.value : 0,
)

/** 回放帧：沿吸附中线按里程归一插值取当前点（平滑循迹） */
const playerPos = computed(() => {
  if (projectedSnapped.value.length < 2) return null
  const snapped = (comparison.value?.snappedPoints || []).filter(
    (p) => Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)),
  )
  const at = getPointAtProgress(
    snapped.map((p) => ({ seq: p.seq, lat: Number(p.lat), lng: Number(p.lng), ts: p.ts ?? 0 })),
    playerProgress.value,
  )
  if (!at) return null
  return snapProjector.value(at.lat, at.lng)
})

/** 气泡：当前时刻（墙钟）+ 瞬时配速（原始轨迹 speed，缺失 --） */
const playerClock = computed(() => {
  const snapped = comparison.value?.snappedPoints || []
  const baseTs = snapped[0]?.ts ?? validPoints.value[0]?.ts ?? Number.NaN
  return formatPlaybackClock(baseTs, playerElapsedMs.value)
})

const playerPaceText = computed(() => {
  const at = getPointAtProgress(validPoints.value, playerProgress.value)
  return formatInstantPace(at?.speed ?? null) + ' /km'
})

/** 已播片段折线（青色高亮：从起点画到当前帧所在线段，提供循迹视觉反馈） */
const playedPolyline = computed(() => {
  const all = projectedSnapped.value
  if (all.length < 2 || !playerPos.value) return ''
  return all.slice(0, Math.max(2, Math.ceil(playerProgress.value * (all.length - 1)) + 1))
    .map((p) => `${p.x},${p.y}`)
    .join(' ')
})

function togglePlay() {
  if (playerTotalMs.value <= 0) return
  playing.value = !playing.value
  if (playing.value) {
    // 播完后再点播放：从头开始
    if (playerElapsedMs.value >= playerTotalMs.value) {
      playerElapsedMs.value = 0
      progressPct.value = 0
    }
    lastTick = performance.now()
    rafId = requestAnimationFrame(tickPlayback)
  } else if (rafId) {
    cancelAnimationFrame(rafId)
    rafId = 0
  }
}

function tickPlayback(now: number) {
  if (!playing.value) return
  const dt = now - lastTick
  lastTick = now
  const total = playerTotalMs.value
  let next = playerElapsedMs.value + dt * playSpeed.value
  if (next >= total) {
    next = total
    playing.value = false
  }
  playerElapsedMs.value = next
  progressPct.value = Math.round((next / total) * 1000)
  if (playing.value) {
    rafId = requestAnimationFrame(tickPlayback)
  } else {
    rafId = 0
  }
}

/** 滑块回跳：按归一进度重置已播时长（保持播放态连续） */
function onSeek(value: number | [number, number]) {
  const v = Array.isArray(value) ? value[0] : value
  playerElapsedMs.value = (v / 1000) * playerTotalMs.value
  if (playing.value && !rafId) {
    lastTick = performance.now()
    rafId = requestAnimationFrame(tickPlayback)
  }
}

function resetPlayback() {
  playing.value = false
  if (rafId) {
    cancelAnimationFrame(rafId)
    rafId = 0
  }
  playerElapsedMs.value = 0
  progressPct.value = 0
}

onBeforeUnmount(() => {
  if (rafId) {
    cancelAnimationFrame(rafId)
    rafId = 0
  }
})


// ===== 配速趋势（纯前端，TASK-219）=====
// 折线几何：X=累计 km（haversine 逐段累加），Y=配速秒/公里反转（快在上，配速图惯例）；
// paceSec null 或 >3600 视为停顿 → 断线（paceSegments 分段）；悬停复用 <title> 范式。
const PW = 800
const PH = 200

interface PaceDisplayItem {
  x: number
  y: number
  distKm: number
  paceSec: number | null
  ts: number
}

const paceSeries = computed(() => computePaceSeries(points.value))

const paceHasDrawable = computed(() => paceSeries.value.some((p) => isDrawablePace(p.paceSec)))

// 区块门控：至少两个轨迹点且存在至少一个可绘配速点
const paceSectionVisible = computed(() => points.value.length > 1 && paceHasDrawable.value)

const totalKm = computed(() => {
  const s = paceSeries.value
  return s.length ? s[s.length - 1].distKm : 0
})

const totalKmText = computed(() => `${totalKm.value.toFixed(2)} km`)

// 可绘配速极值：min=最快（秒数最小）、max=最慢
const paceMinMax = computed(() => {
  const vals = paceSeries.value
    .map((p) => p.paceSec)
    .filter((s): s is number => isDrawablePace(s))
  if (!vals.length) return { min: 0, max: 0 }
  return { min: Math.min(...vals), max: Math.max(...vals) }
})

// 与 paceSeries 对齐的几何数组；不可绘点为 null（断线锚）。Y 反转：快（小 paceSec）在上。
const paceGeometry = computed<(PaceDisplayItem | null)[]>(() => {
  const series = paceSeries.value
  if (series.length < 2) return []
  const { max } = paceMinMax.value
  const pRange = max - paceMinMax.value.min
  const total = totalKm.value
  const innerW = PW - PAD * 2
  const innerH = PH - PAD * 2
  return series.map((p, i) => {
    if (!isDrawablePace(p.paceSec)) return null
    const fx = total > 0 ? p.distKm / total : 0.5
    // Y 反转：pace 小（快）→ fy 大 → y 小（靠上）；pace 大（慢）→ 靠下
    const fy = pRange > 0 ? (max - p.paceSec!) / pRange : 0.5
    return {
      x: Number((PAD + fx * innerW).toFixed(2)),
      y: Number((PH - PAD - fy * innerH).toFixed(2)),
      distKm: p.distKm,
      paceSec: p.paceSec,
      ts: points.value[i].ts,
    }
  })
})

// 分段折线：连续可绘点连成一段，停顿点断开（分段 polyline）
const paceSegments = computed(() => {
  const segs: string[] = []
  let cur: string[] = []
  for (const g of paceGeometry.value) {
    if (!g) {
      if (cur.length) {
        segs.push(cur.join(' '))
        cur = []
      }
      continue
    }
    cur.push(`${g.x},${g.y}`)
  }
  if (cur.length) segs.push(cur.join(' '))
  return segs
})

// 悬停圆点（仅可绘点），title 显示 距离+配速+时刻
const paceDisplay = computed(() =>
  paceGeometry.value.filter((g): g is PaceDisplayItem => g !== null),
)

function paceTitle(g: PaceDisplayItem): string {
  return `dist=${g.distKm.toFixed(2)}km pace=${formatPace(g.paceSec)} ts=${g.ts}`
}

// ===== 公里分段配速与海拔剖面（TASK-273）=====
// 优先消费后端 /splits 切片；任一环节失败静默降级为前端本地切片（computeKilometerSplits 同算法口径），
// 绝不阻塞轨迹与配速主渲染。/splits 仅负责分段配速条形图；海拔展示独立由轨迹点 ele 计算，
// 不依赖 splits.hasElevationData 或其后端汇总字段（避免旧接口/过期切片造成假剖面或误报无数据）。
const splits = ref<RecordSplitsDTO | null>(null)

/** 轨迹加载后异步切片；后端失败 → 纯前端本地切片无缝兜底 */
async function loadSplits(targetId = activeRecordId.value, expectedSeq = loadSeq) {
  if (!targetId || activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
  splits.value = null
  const snapshot = points.value
  if (!snapshot.length) return
  try {
    const res = await getRecordSplits(targetId)
    if (activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
    splits.value = res.data
  } catch {
    if (activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
    splits.value = computeKilometerSplits(snapshot, Number(targetId) || 0)
  }
}

const splitsTotalKm = computed(() =>
  splits.value ? `${(splits.value.totalDistanceMeters / 1000).toFixed(2)} km` : '—',
)

function splitOf(km: number | null | undefined): KilometerSplitDTO | null {
  if (km == null || !splits.value) return null
  return splits.value.splits.find((s) => s.km === km) || null
}

const fastestSplit = computed(() => splitOf(splits.value?.fastestKm))
const slowestSplit = computed(() => splitOf(splits.value?.slowestKm))

/** 公里号标签：整公里 1km/2km...，末尾余程 +0.35km 形态 */
function splitLabel(s: KilometerSplitDTO): string {
  return s.distanceMeters >= 1000 ? `${s.km}km` : `+${(s.distanceMeters / 1000).toFixed(2)}km`
}

// 配速柱相对比例基准：满公里段耗时 min/max（零耗时退化段不参与）
const paceRangeOfSplits = computed(() => {
  const vals = (splits.value?.splits || [])
    .filter((s) => s.distanceMeters >= 1000 && s.elapsedSeconds > 0)
    .map((s) => s.elapsedSeconds)
  if (!vals.length) return null
  return { min: Math.min(...vals), max: Math.max(...vals) }
})

/** 柱长：越快越长（最快 100%、最慢 30%、区间外钳制）；余程段灰条固定 60% */
function barWidthPct(s: KilometerSplitDTO): number {
  if (s.distanceMeters < 1000) return 60
  const range = paceRangeOfSplits.value
  if (!range || range.max === range.min) return 100
  const pct = 100 - ((s.elapsedSeconds - range.min) / (range.max - range.min)) * 70
  return Math.round(Math.max(30, Math.min(100, pct)))
}

/** 柱色：⚡绿=最快、🐢橙=最慢、末尾余程灰、其余蓝 */
function barColor(s: KilometerSplitDTO): string {
  if (s.distanceMeters < 1000) return '#bfbfbf'
  if (s.isFastest) return '#52c41a'
  if (s.isSlowest) return '#fa8c16'
  return '#1677ff'
}

// ===== 海拔剖面 =====
/** 有效海拔值：只有 null/undefined/非有限数值算缺失，0 米是合法海拔。 */
function eleValueOf(p: TrackPointDTO): number | null {
  return p.ele != null && Number.isFinite(p.ele) ? p.ele : null
}

const elePoints = computed(() => points.value.filter((p) => eleValueOf(p) !== null))

/** 有轨迹点时，只要存在有效 ele 就进入海拔展示；不做任何位置/数值上的假数据兜底。 */
const hasElevationData = computed(() => elePoints.value.length > 0)

const eleMinMax = computed(() => {
  const es = elePoints.value.map((p) => p.ele as number)
  if (!es.length) return { min: 0, max: 0 }
  return { min: Math.min(...es), max: Math.max(...es) }
})

/** 累计爬升/下降：相邻两点均有有效 ele 才计高差，缺失点涉及的相邻对跳过（与 utils/splits 同口径）。 */
const elevationTotals = computed(() => {
  const pts = points.value
  let gain = 0
  let loss = 0
  for (let i = 1; i < pts.length; i++) {
    const a = eleValueOf(pts[i - 1])
    const b = eleValueOf(pts[i])
    if (a === null || b === null) continue
    if (b > a) gain += b - a
    else if (b < a) loss += a - b
  }
  return { gain: Math.round(gain * 100) / 100, loss: Math.round(loss * 100) / 100 }
})

/** 高度折线：X=累计公里（复用配速序列口径），Y=海拔归一化（高在上）；全程同海拔退化为中位横线 */
const elevationPolyline = computed(() => {
  const pts = points.value
  const series = paceSeries.value
  const total = totalKm.value
  const { min, max } = eleMinMax.value
  const innerW = PW - PAD * 2
  const innerH = PH - PAD * 2
  const coords: string[] = []
  for (let i = 0; i < pts.length; i++) {
    const ele = eleValueOf(pts[i])
    if (ele === null) continue
    const fx = total > 0 ? series[i].distKm / total : 0.5
    const fy = max > min ? (ele - min) / (max - min) : 0.5
    coords.push(`${(PAD + fx * innerW).toFixed(2)},${(PH - PAD - fy * innerH).toFixed(2)}`)
  }
  return coords.join(' ')
})

// ===== 分段配速展示的格式化辅助 =====
/** 秒 → x时x分x秒（与详情耗时口径一致；公里分段耗时列使用） */
function formatElapsed(seconds?: number): string {
  if (seconds == null || seconds < 0) return '—'
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.round(seconds % 60)
  if (h > 0) return `${h}时${m}分${s}秒`
  if (m > 0) return `${m}分${s}秒`
  return `${s}秒`
}

/** 米每秒 → km/h（一位小数；公里分段均速列使用） */
function formatAvgSpeed(avgSpeed?: number): string {
  if (avgSpeed == null || avgSpeed <= 0) return '—'
  return `${(avgSpeed * 3.6).toFixed(1)} km/h`
}

async function load() {
  const targetId = recordId.value.trim()
  if (!targetId) return
  const seq = ++loadSeq
  loading.value = true
  loadError.value = ''
  permError.value = false
  activeRecordId.value = ''
  points.value = []
  verifyResult.value = null
  summaryDegraded.value = false
  detail.value = null
  appeal.value = null
  detailRefreshing.value = false
  visUpdating.value = false
  visError.value = ''
  likeInfo.value = null
  likeLoading.value = false
  splits.value = null
  comparison.value = null
  compareError.value = ''
  compareLoading.value = false
  resetPlayback()
  try {
    // 全量拉取：首包 size=500；若 total > 已收点数，自动循环分页按批追加直至齐备
    // （防超大死循环，上限 20000 点对齐 DTO 契约；>500 点不再腰斩轨迹与 GPX）
    const firstRes = await getRecordPoints(targetId, 1, 500)
    if (seq !== loadSeq) return
    let allPoints = (firstRes.data && firstRes.data.records) || []
    const totalPoints = (firstRes.data && firstRes.data.total) || allPoints.length
    let curPage = 1
    const pageSize = 500
    while (allPoints.length < totalPoints && allPoints.length < 20000) {
      curPage++
      const nextRes = await getRecordPoints(targetId, curPage, pageSize)
      if (seq !== loadSeq) return
      const nextBatch = (nextRes.data && nextRes.data.records) || []
      if (!nextBatch.length) break
      allPoints = allPoints.concat(nextBatch)
    }
    if (seq !== loadSeq) return
    // 只有在整条记录点列按权限读取成功后才同时发布记录 ID 与点列；旧请求即使迟到也无法写回。
    activeRecordId.value = targetId
    points.value = allPoints
    // 赛段区只挂 D 的 RecordSegmentResults；它按当前记录向服务端读取正式成绩及其独立路线预览。
    // 公里分段切片（TASK-273）：有轨迹点即异步调取 /splits，失败降级本地切片，不阻断主渲染
    void loadSplits(targetId, seq)
    // 智能纠偏对比（TASK-274）：有轨迹点即异步调取 /match/compare，失败降级纯原始轨迹
    void loadComparison(targetId, seq)
    // 摘要头 + 详情指标 + 点赞态：并发调取，任一失败静默降级（403 权限/非通过 6001/摘要缺失均不阻断轨迹渲染）
    await Promise.allSettled([
      getVerifyResult(targetId)
        .then((vr) => {
          if (seq !== loadSeq || activeRecordId.value !== targetId) return
          verifyResult.value = vr.data
        })
        .catch(() => {
          if (seq !== loadSeq || activeRecordId.value !== targetId) return
          summaryDegraded.value = true
        }),
      loadDetail(targetId, seq),
      getRecordLike(targetId)
        .then((res2) => {
          if (seq !== loadSeq || activeRecordId.value !== targetId) return
          likeInfo.value = res2.data
        })
        .catch(() => {
          // 静默降级：点赞态不可用不影响轨迹与配速渲染
        }),
    ])
  } catch (e: any) {
    if (seq !== loadSeq) return
    points.value = []
    activeRecordId.value = ''
    // 服务端归属校验为权威：403/1002 → 权限错误态（不做本地 userId 判断）
    if (e.status === 403 || e.code === 1002) {
      permError.value = true
    } else {
      loadError.value = e.code ? `[${e.code}] ${e.message}` : e.message || '加载轨迹失败'
    }
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

// 纯前端导出：generateGpx → Blob(application/gpx+xml) → objectURL → a[download] 点击 → revoke。
// 按钮已按 points.length 门控；真实浏览器下载点击不跑（type-check + build + 单测承载，TASK-213 口径）。
function exportGpx() {
  const loadedId = activeRecordId.value
  const xml = generateGpx(points.value, { name: `record-${loadedId}` })
  const blob = new Blob([xml], { type: 'application/gpx+xml' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `record-${loadedId}.gpx`
  a.click()
  URL.revokeObjectURL(url)
}

/** 点赞切换（TASK-236）：与动态流同构，点击一键点赞/取消，成功后以服务端计数同步本地态 */
async function toggleLike() {
  if (likeLoading.value) return
  const targetId = activeRecordId.value
  const expectedSeq = loadSeq
  if (!targetId) return
  if (!loggedIn.value) {
    message.warning('请先登录')
    return
  }
  if (likeDisabled.value) {
    message.warning('未通过校验的记录不可点赞')
    return
  }
  likeLoading.value = true
  try {
    const isLiked = likeInfo.value?.liked
    const res = isLiked ? await unlikeRecord(targetId) : await likeRecord(targetId)
    if (activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
    likeInfo.value = res.data
  } catch (e: any) {
    if (activeRecordId.value !== targetId || expectedSeq !== loadSeq) return
    message.error(
      e.code === 6001
        ? '[6001] 未通过校验的记录不可点赞'
        : e.code
          ? `[${e.code}] ${e.message}`
          : (e.message || '操作失败'),
    )
  } finally {
    if (expectedSeq === loadSeq) likeLoading.value = false
  }
}

watch(
  () => route.query.id,
  (id) => {
    const nextId = id == null ? '' : String(id)
    if (!nextId) return
    if (nextId === recordId.value && nextId === activeRecordId.value) return
    recordId.value = nextId
    void load()
  },
)

onMounted(() => {
  // recordId 取自路由 query（对齐 verdict 页范式）
  if (route.query.id) {
    recordId.value = String(route.query.id)
    void load()
  }
})
</script>
