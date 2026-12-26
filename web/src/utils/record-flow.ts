export type RecordFlowStepState = 'finish' | 'process' | 'wait' | 'error'

export interface RecordFlowInput {
  verdict?: number | null
  initialVerdict?: number | null
  appealStatus?: number | null
  contributionState?: string | null
  businessReasonCode?: string | null
  businessReasonLabel?: string | null
}

export interface RecordFlowStep {
  key: string
  title: string
  description: string
  status: RecordFlowStepState
}

export function verdictLabel(verdict?: number | null): string {
  if (verdict === 0) return '校验中'
  if (verdict === 1) return '通过'
  if (verdict === 2) return '未通过'
  return '等待判定'
}

export function appealStatusLabel(status?: number | null): string {
  if (status === 0) return '待复核'
  if (status === 1) return '改判通过'
  if (status === 2) return '维持拒绝'
  return '未申诉'
}

export function contributionStateLabel(state?: string | null): string {
  const labels: Record<string, string> = {
    PENDING_CREDIT: '待计入',
    CREDITED: '已计入',
    INELIGIBLE: '不符合计榜条件',
    WITHDRAWN: '已撤回',
    WITHDRAWING: '撤回处理中',
    SYNCING: '同步中',
    UNAVAILABLE: '暂不可查',
  }
  return state ? labels[state] || '暂不可查' : '等待查榜'
}

const BUSINESS_REASON_LABELS: Record<string, string> = {
  TRACK_QUALITY_INSUFFICIENT: '轨迹质量不足',
  MAP_COVERAGE_INSUFFICIENT: '地图覆盖不足',
  MATCHING_SERVICE_UNAVAILABLE: '匹配服务不可用',
  RULE_HIT: '规则确实命中',
  NONE: '校验通过',
}

/** B 的业务原因是初判解释；优先使用服务端 label，旧数据只有 code 时使用稳定兜底。 */
export function resolveBusinessReasonLabel(
  code?: string | null,
  label?: string | null,
): string {
  if (label && label.trim()) return label.trim()
  return code ? BUSINESS_REASON_LABELS[code] || code : ''
}

export function businessReasonTone(code?: string | null): string {
  if (code === 'NONE') return 'green'
  if (code === 'RULE_HIT') return 'red'
  if (code === 'TRACK_QUALITY_INSUFFICIENT') return 'gold'
  if (code === 'MAP_COVERAGE_INSUFFICIENT' || code === 'MATCHING_SERVICE_UNAVAILABLE') return 'orange'
  return 'default'
}

/** 解释初判业务原因与当前 verdict 的关系，尤其避免把“通过”与覆盖/匹配不足混为一谈。 */
export function businessReasonNote(code?: string | null): string {
  switch (code) {
    case 'MAP_COVERAGE_INSUFFICIENT':
      return '初判未取得 R5 路网结论：地图覆盖不足。该原因可以与判定通过并存，当前是否通过仍以判定结论为准。'
    case 'MATCHING_SERVICE_UNAVAILABLE':
      return '初判未取得 R5 匹配结论：匹配服务不可用或返回空结果。该原因可以与判定通过并存，需结合后续复核。'
    case 'TRACK_QUALITY_INSUFFICIENT':
      return '初判显示轨迹质量不足，仅说明采样或漂移证据不足，不等同于已确认作弊；当前结论以判定为准。'
    case 'RULE_HIT':
      return '初判存在决定性的规则命中；是否改判以及理由以单独展示的终判记录为准。'
    case 'NONE':
      return '初判未发现需要提示的业务异常；后续是否改判见终判记录。'
    default:
      return '历史判定可能尚无稳定业务原因；终判信息请以单独展示的终判记录为准。'
  }
}

/**
 * 把后端的状态码翻译成用户可理解的一条处理链：
 * 提交 → 运动判定 → 申诉 → 终判 → 榜单入账/撤回。
 *
 * 任何未知/暂未加载的信息都保持“等待”，不替服务端猜结论。
 */
export function buildRecordFlow(input: RecordFlowInput): RecordFlowStep[] {
  const { verdict, initialVerdict, appealStatus, contributionState } = input
  const reasonLabel = resolveBusinessReasonLabel(input.businessReasonCode, input.businessReasonLabel)
  const hasAppeal = appealStatus != null
  const overturned = initialVerdict === 2 && verdict === 1

  let verdictDescription = '等待系统核验轨迹'
  let verdictStatus: RecordFlowStepState = 'wait'
  if (verdict === 0) {
    verdictDescription = '正在核验轨迹，请稍候'
    verdictStatus = 'process'
  } else if (verdict === 1) {
    if (overturned) {
      verdictDescription = '初判未通过，经申诉改判通过'
    } else if (input.businessReasonCode === 'MAP_COVERAGE_INSUFFICIENT'
      || input.businessReasonCode === 'MATCHING_SERVICE_UNAVAILABLE') {
      verdictDescription = `初判判定通过（${reasonLabel}，本次未取得 R5 路网结论）`
    } else {
      verdictDescription = '运动真实性校验通过'
    }
    verdictStatus = 'finish'
  } else if (verdict === 2) {
    verdictDescription = reasonLabel
      ? `初判未通过：${reasonLabel}，可查看原因并申诉`
      : '运动真实性校验未通过，可查看原因并申诉'
    verdictStatus = 'error'
  }

  const appealDescription = !hasAppeal
    ? verdict === 2
      ? '如不接受判定，可在下方提交申诉'
      : '本记录尚未申诉'
    : appealStatus === 0
      ? '申诉已提交，等待管理员复核'
      : '申诉已处理，记录保留本次历史'

  let finalDescription = hasAppeal ? '等待管理员终判' : '尚未进入终判'
  let finalStatus: RecordFlowStepState = 'wait'
  if (appealStatus === 0) {
    finalDescription = '等待管理员复核'
    finalStatus = 'process'
  } else if (appealStatus === 1) {
    finalDescription = '改判通过，申诉成立'
    finalStatus = 'finish'
  } else if (appealStatus === 2) {
    finalDescription = '维持拒绝，申诉不成立'
    finalStatus = 'error'
  }

  let contributionDescription = '终判后由榜单服务自动处理入榜或撤回'
  let contributionStatus: RecordFlowStepState = 'wait'
  switch (contributionState) {
    case 'PENDING_CREDIT':
      contributionDescription = '待计入：正在等待榜单投影'
      contributionStatus = 'process'
      break
    case 'CREDITED':
      contributionDescription = '已计入：贡献里程已到账'
      contributionStatus = 'finish'
      break
    case 'INELIGIBLE':
      contributionDescription = '不符合计榜条件：当前不会计入榜单'
      contributionStatus = 'wait'
      break
    case 'WITHDRAWN':
      contributionDescription = '已撤回：不再计入榜单'
      contributionStatus = 'error'
      break
    case 'WITHDRAWING':
      contributionDescription = '撤回处理中：请稍后刷新'
      contributionStatus = 'process'
      break
    case 'SYNCING':
      contributionDescription = '同步中：管理员已终判，正在等待记录状态生效'
      contributionStatus = 'process'
      break
    case 'UNAVAILABLE':
      contributionDescription = '暂不可查：榜单状态查询失败，请稍后重试'
      contributionStatus = 'error'
      break
  }

  return [
    { key: 'submit', title: '提交', description: '轨迹已提交，进入处理流程', status: 'finish' },
    { key: 'verdict', title: '判定', description: verdictDescription, status: verdictStatus },
    { key: 'appeal', title: '申诉', description: appealDescription, status: hasAppeal ? 'finish' : 'wait' },
    { key: 'final', title: '终判', description: finalDescription, status: finalStatus },
    {
      key: 'contribution',
      title: '入榜 / 撤榜',
      description: contributionDescription,
      status: contributionStatus,
    },
  ]
}
