/**
 * 「播放 / 续看 / 重新播放」按钮状态推导
 *
 * 抽成纯函数的原因：这段规则有几个容易写错又不易察觉的边界 ——
 *   - 进度很小（例如 2 小时片子看了 30 秒 → 0.4%，四舍五入后是 0%），
 *     如果拿"百分比 > 0"判断，会误判成没看过，把续播丢掉；
 *   - 服务端标记 played 但本地进度很小的情况；
 *   - 看完之后不该再同时给「从头播放」（与「重新播放」语义重复）。
 */

/** 进度 ≥ 该值即视为已看完 */
export const FINISHED_PROGRESS_THRESHOLD = 95

/** 播放进度百分比（0~100 的整数；无法计算时返回 0） */
export function calculateProgressPercent(
  positionTicks?: number,
  totalTicks?: number
): number {
  if (!positionTicks || !totalTicks || totalTicks <= 0) {
    return 0
  }
  return Math.round((positionTicks / totalTicks) * 100)
}

export type PlayActionKind = 'play' | 'resume' | 'restart'

export interface PlayActionState {
  kind: PlayActionKind
  /** 主按钮文案 */
  label: string
  /** 展示用的百分比；null 表示不展示数字 */
  percent: number | null
  /** 传给 /player/:id?resume= 的值 */
  resume: 'true' | 'false'
  /** 是否额外渲染次要的「从头播放」按钮 */
  showRestartAction: boolean
}

export function resolvePlayAction(input: {
  positionTicks?: number
  runTimeTicks?: number
  played?: boolean
}): PlayActionState {
  const positionTicks = input.positionTicks ?? 0
  const percent = calculateProgressPercent(input.positionTicks, input.runTimeTicks)
  const finished = Boolean(input.played) || percent >= FINISHED_PROGRESS_THRESHOLD

  // 注意用 positionTicks 而不是 percent 判断"有没有看过"：
  // 刚开播不久时 percent 可能四舍五入成 0，但进度确实存在，必须续播。
  if (positionTicks > 0 && !finished) {
    return {
      kind: 'resume',
      label: '续看',
      percent,
      resume: 'true',
      showRestartAction: true,
    }
  }

  if (finished) {
    return {
      kind: 'restart',
      label: '重新播放',
      percent: null,
      resume: 'false',
      showRestartAction: false,
    }
  }

  return {
    kind: 'play',
    label: '播放',
    percent: null,
    resume: 'false',
    showRestartAction: false,
  }
}

/** 供 UI 展示的百分比文案（进度存在但不足 1% 时给出可读的「<1%」） */
export function formatProgressPercent(percent: number | null): string | null {
  if (percent === null) {
    return null
  }
  if (percent <= 0) {
    return '<1%'
  }
  return `${percent}%`
}
