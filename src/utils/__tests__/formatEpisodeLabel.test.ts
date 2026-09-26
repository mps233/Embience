/**
 * 「当前播放位置」文案测试
 *
 * 用于弹幕面板显示"正在看第几季第几集"，格式需与播放页标题保持一致。
 */
import { describe, expect, it } from 'vitest'
import { formatEpisodeLabel } from '../format'

describe('formatEpisodeLabel', () => {
  it('剧集：显示「剧名 · 第N季 第M集」', () => {
    expect(
      formatEpisodeLabel({
        type: 'Episode',
        name: '第3集 标题',
        seriesName: '夏花',
        parentIndexNumber: 1,
        indexNumber: 3,
      })
    ).toBe('夏花 · 第1季 第3集')
  })

  it('缺季信息时只显示集数', () => {
    expect(
      formatEpisodeLabel({
        type: 'Episode',
        name: '第3集',
        seriesName: '夏花',
        indexNumber: 3,
      })
    ).toBe('夏花 · 第3集')
  })

  it('缺集数信息时只显示季', () => {
    expect(
      formatEpisodeLabel({
        type: 'Episode',
        name: '特别篇',
        seriesName: '夏花',
        parentIndexNumber: 2,
      })
    ).toBe('夏花 · 第2季')
  })

  it('季与集都缺失时退回「剧名 · 剧集名」', () => {
    expect(
      formatEpisodeLabel({ type: 'Episode', name: '特别篇', seriesName: '夏花' })
    ).toBe('夏花 · 特别篇')
  })

  it('没有剧名时只显示位置', () => {
    expect(
      formatEpisodeLabel({ type: 'Episode', name: '第3集', indexNumber: 3 })
    ).toBe('第3集')
  })

  it('电影等其他类型直接用名称', () => {
    expect(formatEpisodeLabel({ type: 'Movie', name: '欢迎来龙餐馆' })).toBe('欢迎来龙餐馆')
    expect(formatEpisodeLabel({ name: '某部剧' })).toBe('某部剧')
  })

  it('名称为空时返回空串（调用方据此不渲染信息区）', () => {
    expect(formatEpisodeLabel({ type: 'Movie' })).toBe('')
    expect(formatEpisodeLabel({ type: 'Episode' })).toBe('')
  })

  it('第 0 季/第 0 集这类边界值也会展示（不当作缺失）', () => {
    expect(
      formatEpisodeLabel({ type: 'Episode', name: 'x', seriesName: 'y', parentIndexNumber: 0, indexNumber: 0 })
    ).toBe('y · 第0季 第0集')
  })
})
