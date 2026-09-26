/**
 * libass 字幕渲染（JASSUB）单元测试
 *
 * 只覆盖纯逻辑：编码判定、延迟符号映射、服务端字体列表解析、URL 构造、字体合并去重。
 * 真正的渲染行为依赖 Worker/WebGL，无法在 jsdom 中验证，由手工回归覆盖。
 */
import { describe, expect, it } from 'vitest'
import {
  buildFallbackFontUrl,
  mergeFontSources,
  parseFallbackFontList,
  resolveJassubTimeOffset,
  shouldUseLibassRenderer,
} from '../assRenderer'

describe('是否需要 libass 渲染', () => {
  it('ass / ssa 走 libass', () => {
    expect(shouldUseLibassRenderer('ass')).toBe(true)
    expect(shouldUseLibassRenderer('ASS')).toBe(true)
    expect(shouldUseLibassRenderer(' ssa ')).toBe(true)
  })

  it('srt / vtt / subrip 不走 libass（交给原生 track）', () => {
    expect(shouldUseLibassRenderer('srt')).toBe(false)
    expect(shouldUseLibassRenderer('vtt')).toBe(false)
    expect(shouldUseLibassRenderer('subrip')).toBe(false)
    expect(shouldUseLibassRenderer(undefined)).toBe(false)
  })

  it('总开关关闭时一律不用', () => {
    expect(shouldUseLibassRenderer('ass', false)).toBe(false)
  })
})

describe('字幕延迟符号映射', () => {
  it('UI 的「延迟 +0.5s」映射为负的 timeOffset（字幕更晚出现）', () => {
    // JASSUB 内部为 renderer._draw(mediaTime + timeOffset)，符号与 UI 语义相反
    expect(resolveJassubTimeOffset(0.5)).toBe(-0.5)
    expect(resolveJassubTimeOffset(-1.5)).toBe(1.5)
    expect(resolveJassubTimeOffset(0)).toBe(0)
  })

  it('非法输入归零', () => {
    expect(resolveJassubTimeOffset(Number.NaN)).toBe(0)
    expect(resolveJassubTimeOffset(Number.POSITIVE_INFINITY)).toBe(0)
  })
})

describe('服务端 fallback 字体列表解析', () => {
  it('字符串数组', () => {
    expect(parseFallbackFontList(['A.ttf', 'B.otf'])).toEqual(['A.ttf', 'B.otf'])
  })

  it('对象数组（Name / name / FileName）', () => {
    expect(
      parseFallbackFontList([{ Name: 'A.ttf' }, { name: 'B.otf' }, { FileName: 'C.ttf' }])
    ).toEqual(['A.ttf', 'B.otf', 'C.ttf'])
  })

  it('包在 Fonts 字段里', () => {
    expect(parseFallbackFontList({ Fonts: ['A.ttf'] })).toEqual(['A.ttf'])
  })

  it('空值 / 未知形状返回空数组', () => {
    expect(parseFallbackFontList(null)).toEqual([])
    expect(parseFallbackFontList([])).toEqual([])
    expect(parseFallbackFontList({})).toEqual([])
    expect(parseFallbackFontList('A.ttf')).toEqual([])
    expect(parseFallbackFontList([{ foo: 'bar' }])).toEqual([])
  })

  it('过滤空白项', () => {
    expect(parseFallbackFontList(['A.ttf', '   ', ''])).toEqual(['A.ttf'])
  })
})

describe('fallback 字体 URL 构造', () => {
  it('拼接服务端路径并带上 api_key', () => {
    expect(buildFallbackFontUrl('http://nas:8096/', 'NotoSansCJK.ttf', 'tok')).toBe(
      'http://nas:8096/FallbackFont/Fonts/NotoSansCJK.ttf?api_key=tok'
    )
  })

  it('没有 api_key 时不追加查询参数', () => {
    expect(buildFallbackFontUrl('http://nas:8096', 'A.ttf')).toBe(
      'http://nas:8096/FallbackFont/Fonts/A.ttf'
    )
  })

  it('字体名中的空格与中文会被编码，但保留目录分隔符', () => {
    const url = buildFallbackFontUrl('http://nas:8096', '子目录/字体 A.ttf')
    expect(url).toContain('%E5%AD%90%E7%9B%AE%E5%BD%95/')
    expect(url).toContain('%20')
  })
})

describe('字体来源合并', () => {
  it('按顺序合并并去重', () => {
    expect(
      mergeFontSources(['a.ttf', 'b.ttf'], ['b.ttf', 'c.ttf'], undefined)
    ).toEqual(['a.ttf', 'b.ttf', 'c.ttf'])
  })

  it('忽略空白项', () => {
    expect(mergeFontSources(['  ', 'a.ttf'], [''])).toEqual(['a.ttf'])
  })

  it('全是 undefined 时返回空数组', () => {
    expect(mergeFontSources(undefined, undefined)).toEqual([])
  })
})
