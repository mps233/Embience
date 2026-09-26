/**
 * 播放策略决策单元测试
 *
 * 关键约定：
 *  - 原生优先：浏览器能解就绝不用 wasm 软解（更省电、无额外下载）
 *  - 软解是兜底，且必须显式开启（libmediaEnabled 默认 false）
 *  - 未知原生能力时不冒进：先走原生
 */
import { describe, expect, it } from 'vitest'
import {
  decidePlaybackStrategy,
  requiresClientDecode,
} from '../playbackStrategy'

describe('需要客户端解码的编码判定', () => {
  it('MPEG-2 / VC-1 / VVC 等判定为必须客户端解码', () => {
    expect(requiresClientDecode('mpeg2video')).toBe(true)
    expect(requiresClientDecode('vc1')).toBe(true)
    expect(requiresClientDecode('wmv3')).toBe(true)
    expect(requiresClientDecode('vvc')).toBe(true)
  })

  it('h264 / hevc / av1 不在此列（取决于能力探测）', () => {
    expect(requiresClientDecode('h264')).toBe(false)
    expect(requiresClientDecode('hevc')).toBe(false)
    expect(requiresClientDecode('av1')).toBe(false)
    expect(requiresClientDecode(undefined)).toBe(false)
  })
})

describe('播放策略决策', () => {
  it('未启用软解时一律原生', () => {
    const decision = decidePlaybackStrategy({
      libmediaEnabled: false,
      videoCodec: 'hevc',
      nativeVideoSupported: false,
      serverCanTranscode: false,
    })
    expect(decision.strategy).toBe('native')
    expect(decision.reason).toContain('未启用')
  })

  it('浏览器原生支持时用原生（即使软解已启用）', () => {
    const decision = decidePlaybackStrategy({
      libmediaEnabled: true,
      videoCodec: 'h264',
      nativeVideoSupported: true,
    })
    expect(decision.strategy).toBe('native')
    expect(decision.reason).toContain('原生支持')
  })

  it('浏览器明确不支持 + 软解已启用 → 客户端软解', () => {
    const decision = decidePlaybackStrategy({
      libmediaEnabled: true,
      videoCodec: 'hevc',
      nativeVideoSupported: false,
      serverCanTranscode: true,
    })
    expect(decision.strategy).toBe('libmedia')
    expect(decision.reason).toContain('客户端软解')
  })

  it('服务端无法转码且浏览器不支持 → 只能软解，理由里点明', () => {
    const decision = decidePlaybackStrategy({
      libmediaEnabled: true,
      videoCodec: 'hevc',
      nativeVideoSupported: false,
      serverCanTranscode: false,
    })
    expect(decision.strategy).toBe('libmedia')
    expect(decision.reason).toContain('服务端无法转码')
  })

  it('明确属于「浏览器解不了」的编码即使能力未知也走软解', () => {
    const decision = decidePlaybackStrategy({
      libmediaEnabled: true,
      videoCodec: 'mpeg2video',
      serverCanTranscode: false,
    })
    expect(decision.strategy).toBe('libmedia')
  })

  it('原生能力未知时不冒进，先走原生', () => {
    const decision = decidePlaybackStrategy({
      libmediaEnabled: true,
      videoCodec: 'hevc',
    })
    expect(decision.strategy).toBe('native')
    expect(decision.reason).toContain('无法确认')
  })

  it('软解资源未就绪时退回原生，避免必然失败', () => {
    const decision = decidePlaybackStrategy({
      libmediaEnabled: true,
      videoCodec: 'hevc',
      nativeVideoSupported: false,
      libmediaReady: false,
    })
    expect(decision.strategy).toBe('native')
    expect(decision.reason).toContain('尚未就绪')
  })

  it('用户显式要求原生时，即使解不了也尊重选择', () => {
    const decision = decidePlaybackStrategy({
      libmediaEnabled: true,
      preference: 'native',
      videoCodec: 'hevc',
      nativeVideoSupported: false,
    })
    expect(decision.strategy).toBe('native')
    expect(decision.reason).toContain('手动')
  })

  it('用户显式要求软解时优先软解', () => {
    const decision = decidePlaybackStrategy({
      libmediaEnabled: true,
      preference: 'libmedia',
      videoCodec: 'h264',
      nativeVideoSupported: true,
    })
    expect(decision.strategy).toBe('libmedia')
    expect(decision.reason).toContain('手动')
  })

  it('用户要求软解但能力未启用 → 退回原生并说明', () => {
    const decision = decidePlaybackStrategy({
      libmediaEnabled: false,
      preference: 'libmedia',
      videoCodec: 'h264',
    })
    expect(decision.strategy).toBe('native')
    expect(decision.reason).toContain('未启用')
  })
})
