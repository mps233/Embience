/**
 * 浏览器能力探测单元测试
 *
 * 覆盖点：
 *  - 编码别名归一化与探测串构造（含 HEVC 10bit 必须探测 Main10 这一关键点）
 *  - MediaCapabilities / VideoDecoder / canPlayType 三级回退
 *  - 探测结果缓存
 *  - 音频编码无探测串时直接判定不支持（dts/truehd 等）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildAudioMimeType,
  buildVideoMimeType,
  buildVideoProbeCodec,
  clearCapabilityCache,
  formatCapabilitySummary,
  getBrowserCapabilitySnapshot,
  normalizeAudioCodec,
  normalizeVideoCodec,
  probeAudioCapability,
  probeContainer,
  probeVideoCapability,
  resolveHevcProbeCodec,
} from '../capabilityProbe'

interface DecodingInfoConfig {
  type: string
  video?: { contentType: string; width?: number; height?: number }
  audio?: { contentType: string; channels?: string; samplerate?: number; bitrate?: number }
}

interface DecodingInfoResult {
  supported: boolean
  smooth?: boolean
  powerEfficient?: boolean
}

type MediaCapabilitiesStub = {
  decodingInfo: ReturnType<typeof vi.fn>
}

function installMediaCapabilities(impl: (config: DecodingInfoConfig) => Promise<DecodingInfoResult>) {
  const stub: MediaCapabilitiesStub = { decodingInfo: vi.fn(impl) }
  Object.defineProperty(navigator, 'mediaCapabilities', {
    configurable: true,
    value: stub,
  })
  return stub
}

function removeMediaCapabilities() {
  Object.defineProperty(navigator, 'mediaCapabilities', {
    configurable: true,
    value: undefined,
  })
}

function installVideoDecoder(impl: (config: VideoDecoderConfig) => Promise<{ supported?: boolean }>) {
  const isConfigSupported = vi.fn(impl)
  Object.defineProperty(globalThis, 'VideoDecoder', {
    configurable: true,
    writable: true,
    value: function VideoDecoderStub() {} as unknown as typeof VideoDecoder,
  })
  ;(
    globalThis.VideoDecoder as unknown as { isConfigSupported: typeof isConfigSupported }
  ).isConfigSupported = isConfigSupported
  return isConfigSupported
}

function removeVideoDecoder() {
  Object.defineProperty(globalThis, 'VideoDecoder', {
    configurable: true,
    writable: true,
    value: undefined,
  })
}

beforeEach(() => {
  clearCapabilityCache()
  removeVideoDecoder()
  removeMediaCapabilities()
})

afterEach(() => {
  vi.restoreAllMocks()
  removeVideoDecoder()
  removeMediaCapabilities()
})

describe('编码别名归一化', () => {
  it('视频编码别名映射到规范名', () => {
    expect(normalizeVideoCodec('avc1')).toBe('h264')
    expect(normalizeVideoCodec('H265')).toBe('hevc')
    expect(normalizeVideoCodec('hvc1')).toBe('hevc')
    expect(normalizeVideoCodec('av01')).toBe('av1')
    expect(normalizeVideoCodec('wmv3')).toBe('vc1')
    expect(normalizeVideoCodec('mpeg2')).toBe('mpeg2video')
  })

  it('未知编码保留小写原名', () => {
    expect(normalizeVideoCodec('SomeCodec')).toBe('somecodec')
    expect(normalizeVideoCodec('')).toBe('')
    expect(normalizeVideoCodec(undefined)).toBe('')
  })

  it('音频编码别名映射到规范名', () => {
    expect(normalizeAudioCodec('dca')).toBe('dts')
    expect(normalizeAudioCodec('dtshd_ma')).toBe('dts')
    expect(normalizeAudioCodec('mlp')).toBe('truehd')
    expect(normalizeAudioCodec('ec3')).toBe('eac3')
  })
})

describe('HEVC 位深决定探测串', () => {
  it('8bit 与未知位深探测 Main', () => {
    expect(resolveHevcProbeCodec(8)).toBe('hvc1.1.6.L93.B0')
    expect(resolveHevcProbeCodec(undefined)).toBe('hvc1.1.6.L93.B0')
  })

  it('10bit 及以上探测 Main10', () => {
    expect(resolveHevcProbeCodec(10)).toBe('hvc1.2.4.L120.B0')
    expect(resolveHevcProbeCodec(12)).toBe('hvc1.2.4.L120.B0')
    expect(buildVideoProbeCodec({ codec: 'hevc', bitDepth: 10 })).toBe('hvc1.2.4.L120.B0')
  })

  it('没有可靠探测串的编码返回 null', () => {
    expect(buildVideoProbeCodec({ codec: 'mpeg2video' })).toBeNull()
    expect(buildVideoProbeCodec({ codec: 'vc1' })).toBeNull()
    expect(buildVideoProbeCodec({ codec: 'vvc' })).toBeNull()
  })

  it('MIME 构造会带上探测串', () => {
    expect(buildVideoMimeType('hevc')).toContain('hvc1.')
    expect(buildVideoMimeType('mpeg2video')).toBe('video/mp4')
  })
})

describe('音频 MIME 构造', () => {
  it('浏览器能认的编码给出 MIME', () => {
    expect(buildAudioMimeType('aac')).toContain('mp4a.40.2')
    expect(buildAudioMimeType('eac3')).toContain('ec-3')
    expect(buildAudioMimeType('flac')).toContain('flac')
  })

  it('浏览器不认的编码返回 null', () => {
    expect(buildAudioMimeType('dts')).toBeNull()
    expect(buildAudioMimeType('truehd')).toBeNull()
    expect(buildAudioMimeType('wma')).toBeNull()
    expect(buildAudioMimeType('ape')).toBeNull()
  })
})

describe('视频能力探测', () => {
  it('MediaCapabilities 判定支持时返回 supported/smooth/powerEfficient', async () => {
    const stub = installMediaCapabilities(async () => ({
      supported: true,
      smooth: true,
      powerEfficient: true,
    }))

    const result = await probeVideoCapability({ codec: 'h264', width: 1920, height: 1080 })

    expect(result.supported).toBe(true)
    expect(result.smooth).toBe(true)
    expect(result.powerEfficient).toBe(true)
    expect(result.source).toBe('mediaCapabilities')
    expect(stub.decodingInfo).toHaveBeenCalledTimes(1)
    expect(stub.decodingInfo.mock.calls[0][0]).toMatchObject({
      type: 'file',
      video: { contentType: 'video/mp4; codecs="avc1.640028"', width: 1920, height: 1080 },
    })
  })

  it('MediaCapabilities 判定不支持时结果是 false，且不会误判 smooth', async () => {
    installMediaCapabilities(async () => ({
      supported: false,
      smooth: true,
      powerEfficient: true,
    }))

    const result = await probeVideoCapability({ codec: 'hevc', height: 1080, bitDepth: 10 })
    expect(result.supported).toBe(false)
    expect(result.smooth).toBe(false)
  })

  it('MediaCapabilities 抛异常时回退到 VideoDecoder', async () => {
    installMediaCapabilities(async () => {
      throw new Error('boom')
    })
    const isConfigSupported = installVideoDecoder(async () => ({ supported: true }))

    const result = await probeVideoCapability({ codec: 'av1', height: 1080 })
    expect(result.supported).toBe(true)
    expect(result.source).toBe('videoDecoder')
    expect(isConfigSupported).toHaveBeenCalled()
  })

  it('VideoDecoder.isConfigSupported 抛异常（国产浏览器 HEVC 场景）时判定不支持而不崩溃', async () => {
    installMediaCapabilities(async () => {
      throw new Error('boom')
    })
    installVideoDecoder(async () => {
      throw new Error('Failed to parse codec string')
    })

    const result = await probeVideoCapability({ codec: 'hevc' })
    expect(result.supported).toBe(false)
    expect(result.reason).toContain('codec string')
  })

  it('两个 API 都没有时回退 canPlayType', async () => {
    const canPlayType = vi
      .spyOn(HTMLMediaElement.prototype, 'canPlayType')
      .mockImplementation((mime: string) => (mime.includes('avc1') ? 'probably' : ''))

    const supported = await probeVideoCapability({ codec: 'h264' })
    expect(supported.supported).toBe(true)
    expect(supported.source).toBe('canPlayType')

    clearCapabilityCache()
    const unsupported = await probeVideoCapability({ codec: 'hevc' })
    expect(unsupported.supported).toBe(false)

    canPlayType.mockRestore()
  })

  it('相同参数只探测一次（缓存生效）', async () => {
    const stub = installMediaCapabilities(async () => ({
      supported: true,
      smooth: true,
      powerEfficient: false,
    }))

    await probeVideoCapability({ codec: 'h264', height: 1080 })
    await probeVideoCapability({ codec: 'avc', height: 1080 })
    expect(stub.decodingInfo).toHaveBeenCalledTimes(1)
  })

  it('分辨率跨档（1080p / 4K）会分别探测', async () => {
    const stub = installMediaCapabilities(async () => ({
      supported: true,
      smooth: true,
      powerEfficient: false,
    }))

    await probeVideoCapability({ codec: 'h264', height: 1080 })
    await probeVideoCapability({ codec: 'h264', height: 2160 })
    expect(stub.decodingInfo).toHaveBeenCalledTimes(2)
  })
})

describe('音频能力探测', () => {
  it('没有探测串的编码直接判定不支持，不调用浏览器 API', async () => {
    const stub = installMediaCapabilities(async () => ({ supported: true, smooth: true }))

    const result = await probeAudioCapability({ codec: 'dts', channels: 6 })
    expect(result.supported).toBe(false)
    expect(stub.decodingInfo).not.toHaveBeenCalled()
  })

  it('aac 走 MediaCapabilities', async () => {
    installMediaCapabilities(async () => ({ supported: true, smooth: true, powerEfficient: true }))

    const result = await probeAudioCapability({ codec: 'aac', channels: 2 })
    expect(result.supported).toBe(true)
    expect(result.source).toBe('mediaCapabilities')
  })

  it('多声道不影响探测调用（声道数是入参）', async () => {
    const stub = installMediaCapabilities(async () => ({ supported: true, smooth: true }))

    await probeAudioCapability({ codec: 'ac3', channels: 6 })
    expect(stub.decodingInfo.mock.calls[0][0].audio.channels).toBe('6')
  })
})

describe('容器探测', () => {
  it('未知容器判定为不支持并说明原因', () => {
    const result = probeContainer('rmvb')
    expect(result.supported).toBe(false)
    expect(result.reason).toContain('rmvb')
  })

  it('缺少容器信息时给出明确原因', () => {
    expect(probeContainer(undefined).reason).toBe('未提供容器信息')
  })
})

describe('能力快照', () => {
  it('汇总五个编码的探测结果', async () => {
    installMediaCapabilities(async (config: DecodingInfoConfig) => ({
      supported: !config.video.contentType.includes('hvc1'),
      smooth: true,
      powerEfficient: true,
    }))

    const snapshot = await getBrowserCapabilitySnapshot(true)
    expect(snapshot.h264.supported).toBe(true)
    // 模拟"没有 HEVC 硬解"的 Chrome
    expect(snapshot.hevc.supported).toBe(false)
    expect(snapshot.hevc10bit.supported).toBe(false)

    const summary = formatCapabilitySummary(snapshot)
    expect(summary).toContain('H.264 ✅')
    expect(summary).toContain('HEVC ❌')
  })

  it('快照会被缓存', async () => {
    const stub = installMediaCapabilities(async () => ({
      supported: true,
      smooth: true,
      powerEfficient: true,
    }))

    await getBrowserCapabilitySnapshot(true)
    const callsAfterFirst = stub.decodingInfo.mock.calls.length
    await getBrowserCapabilitySnapshot()
    expect(stub.decodingInfo.mock.calls.length).toBe(callsAfterFirst)
  })
})
