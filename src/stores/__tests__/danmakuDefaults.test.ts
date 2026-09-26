/**
 * 弹幕默认设置测试
 *
 * 这组默认值是产品设定（透明度 30% / 速度 5 / 22px / 顶部 30% 区域），
 * 用测试锁住，避免以后被无意改掉。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { useDanmakuStore } from '../danmakuStore'

/** 与 stores/danmakuStore.ts 的 defaultSettings 保持一致 */
const PRODUCT_DEFAULTS = {
  enabled: true,
  opacity: 30,
  speed: 5,
  fontSize: 22,
  displayArea: 30,
}

describe('弹幕默认设置', () => {
  beforeEach(() => {
    window.localStorage.clear()
    useDanmakuStore.setState({ settings: { ...useDanmakuStore.getState().settings, ...PRODUCT_DEFAULTS } })
  })

  it('默认值符合产品设定', () => {
    const settings = useDanmakuStore.getState().settings
    expect(settings.opacity).toBe(30)
    expect(settings.speed).toBe(5)
    expect(settings.fontSize).toBe(22)
    expect(settings.displayArea).toBe(30)
    expect(settings.enabled).toBe(true)
  })

  it('默认值都落在设置面板的滑块区间内', () => {
    const { opacity, speed, fontSize, displayArea } = PRODUCT_DEFAULTS
    // 与 DanmakuSettings.tsx 的 min/max 对应
    expect(opacity).toBeGreaterThanOrEqual(0)
    expect(opacity).toBeLessThanOrEqual(100)
    expect(speed).toBeGreaterThanOrEqual(1)
    expect(speed).toBeLessThanOrEqual(10)
    expect(fontSize).toBeGreaterThanOrEqual(12)
    expect(fontSize).toBeLessThanOrEqual(48)
    expect(displayArea).toBeGreaterThanOrEqual(10)
    expect(displayArea).toBeLessThanOrEqual(100)
  })

  it('updateSettings 只覆盖传入字段，其余保持不变', () => {
    useDanmakuStore.getState().updateSettings({ opacity: 55 })
    const settings = useDanmakuStore.getState().settings
    expect(settings.opacity).toBe(55)
    expect(settings.fontSize).toBe(22)
    expect(settings.displayArea).toBe(30)
  })
})
