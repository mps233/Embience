/**
 * 播放按钮状态推导单元测试
 *
 * 重点覆盖容易写错的边界：
 *   进度很小（四舍五入后 0%）时不能丢掉续播；
 *   看完（played 或 ≥95%）时给出「重新播放」且不再重复「从头播放」。
 */
import { describe, expect, it } from 'vitest'
import {
  calculateProgressPercent,
  FINISHED_PROGRESS_THRESHOLD,
  formatProgressPercent,
  resolvePlayAction,
} from '../playbackState'

/** 1 小时片长（ticks） */
const ONE_HOUR = 3600 * 10_000_000

describe('calculateProgressPercent', () => {
  it('正常换算并四舍五入', () => {
    expect(calculateProgressPercent(ONE_HOUR / 2, ONE_HOUR)).toBe(50)
    expect(calculateProgressPercent(ONE_HOUR / 20, ONE_HOUR)).toBe(5)
  })

  it('缺少或非法入参时返回 0', () => {
    expect(calculateProgressPercent(undefined, ONE_HOUR)).toBe(0)
    expect(calculateProgressPercent(100, undefined)).toBe(0)
    expect(calculateProgressPercent(100, 0)).toBe(0)
    expect(calculateProgressPercent(0, ONE_HOUR)).toBe(0)
  })

  it('极小进度会四舍五入成 0（这正是不能拿百分比判断是否看过的原因）', () => {
    // 1 小时看了 10 秒 ≈ 0.28%
    const tenSeconds = 10 * 10_000_000
    expect(calculateProgressPercent(tenSeconds, ONE_HOUR)).toBe(0)
  })
})

describe('resolvePlayAction', () => {
  it('没看过 → 播放 / resume=false / 无从头播放', () => {
    const state = resolvePlayAction({ positionTicks: 0, runTimeTicks: ONE_HOUR })
    expect(state.kind).toBe('play')
    expect(state.label).toBe('播放')
    expect(state.percent).toBeNull()
    expect(state.resume).toBe('false')
    expect(state.showRestartAction).toBe(false)
  })

  it('缺失数据也按没看过处理', () => {
    const state = resolvePlayAction({})
    expect(state.kind).toBe('play')
    expect(state.resume).toBe('false')
  })

  it('看了 5% → 续看 5% / resume=true / 同时给从头播放', () => {
    const state = resolvePlayAction({
      positionTicks: ONE_HOUR * 0.05,
      runTimeTicks: ONE_HOUR,
    })
    expect(state.kind).toBe('resume')
    expect(state.label).toBe('续看')
    expect(state.percent).toBe(5)
    expect(state.resume).toBe('true')
    expect(state.showRestartAction).toBe(true)
  })

  it('进度极小（百分比为 0）仍然续播 —— 不能把已看过的当成没看过', () => {
    const tenSeconds = 10 * 10_000_000
    const state = resolvePlayAction({ positionTicks: tenSeconds, runTimeTicks: ONE_HOUR })
    expect(state.kind).toBe('resume')
    expect(state.resume).toBe('true')
    expect(state.percent).toBe(0)
    // 展示层把它渲染成「<1%」
    expect(formatProgressPercent(state.percent)).toBe('<1%')
  })

  it('服务端标记 played → 重新播放，且不再重复「从头播放」', () => {
    const state = resolvePlayAction({
      positionTicks: ONE_HOUR * 0.3,
      runTimeTicks: ONE_HOUR,
      played: true,
    })
    expect(state.kind).toBe('restart')
    expect(state.label).toBe('重新播放')
    expect(state.resume).toBe('false')
    expect(state.showRestartAction).toBe(false)
  })

  it(`进度达到阈值（${FINISHED_PROGRESS_THRESHOLD}%）即视为看完`, () => {
    const atThreshold = resolvePlayAction({
      positionTicks: ONE_HOUR * (FINISHED_PROGRESS_THRESHOLD / 100),
      runTimeTicks: ONE_HOUR,
    })
    expect(atThreshold.kind).toBe('restart')

    const justBelow = resolvePlayAction({
      positionTicks: ONE_HOUR * ((FINISHED_PROGRESS_THRESHOLD - 1) / 100),
      runTimeTicks: ONE_HOUR,
    })
    expect(justBelow.kind).toBe('resume')
  })

  it('resume 参数与状态严格对应（详情页据此跳转）', () => {
    const cases: Array<[Parameters<typeof resolvePlayAction>[0], string]> = [
      [{ positionTicks: 0, runTimeTicks: ONE_HOUR }, 'false'],
      [{ positionTicks: ONE_HOUR * 0.5, runTimeTicks: ONE_HOUR }, 'true'],
      [{ positionTicks: ONE_HOUR, runTimeTicks: ONE_HOUR }, 'false'],
    ]
    cases.forEach(([input, expected]) => {
      expect(resolvePlayAction(input).resume).toBe(expected)
    })
  })
})

describe('formatProgressPercent', () => {
  it('null 表示不展示', () => {
    expect(formatProgressPercent(null)).toBeNull()
  })

  it('0% 展示为 <1%', () => {
    expect(formatProgressPercent(0)).toBe('<1%')
  })

  it('正常百分比原样展示', () => {
    expect(formatProgressPercent(5)).toBe('5%')
    expect(formatProgressPercent(94)).toBe('94%')
  })
})
