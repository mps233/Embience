/**
 * 浏览器解码能力探测
 *
 * 为什么需要它：
 *   现有实现（以及 jellyfin-web / Emby Web 至今的做法）是在 DeviceProfile 里
 *   「声明式」地告诉服务端浏览器能解什么，猜错时只能靠一次失败的播放尝试来回退。
 *   典型症状：Chrome 上没有 HEVC 硬解的机器，DeviceProfile 仍声明可直连 hevc，
 *   于是一次必然失败的 DirectPlay 之后才回退到转码（每次播放都多付一次代价）。
 *
 * 本模块把这件事变成「探测」：
 *   1. MediaCapabilities.decodingInfo()（最准，能给出 smooth / powerEfficient）
 *   2. VideoDecoder.isConfigSupported()（WebCodecs 路径，注意部分国产浏览器会抛异常）
 *   3. HTMLVideoElement.canPlayType() / MediaSource.isTypeSupported()（兜底）
 *
 * 所有探测结果都会缓存，避免每次播放都重复探测。
 */

export type CapabilitySource =
  | 'mediaCapabilities'
  | 'videoDecoder'
  | 'canPlayType'
  | 'mediaSource'
  | 'unsupported-api'
  | 'assumed'

export interface DecodingCapability {
  supported: boolean
  /** 是否足够流畅（MediaCapabilities 才有意义，其余来源按 supported 推断） */
  smooth: boolean
  /** 是否省电（通常意味着走硬件解码） */
  powerEfficient: boolean
  source: CapabilitySource
  /** 探测用的 codec 字符串，便于排查 */
  probeCodec?: string
  reason?: string
}

export interface VideoCapabilityInput {
  /** 服务端给出的编码名，如 hevc / h264 / av1 / mpeg2video / vc1 / vp9 */
  codec?: string
  width?: number
  height?: number
  /** bps */
  bitrate?: number
  framerate?: number
  /** 位深，10 位会用于选择 HEVC Main10 的探测串 */
  bitDepth?: number
}

export interface AudioCapabilityInput {
  codec?: string
  channels?: number
  sampleRate?: number
  bitrate?: number
}

/** 视频编码别名归一化 */
const VIDEO_CODEC_ALIASES: Record<string, string> = {
  avc: 'h264',
  avc1: 'h264',
  h264: 'h264',
  x264: 'h264',
  h265: 'hevc',
  hevc: 'hevc',
  hvc1: 'hevc',
  hev1: 'hevc',
  av01: 'av1',
  av1: 'av1',
  vp09: 'vp9',
  vp9: 'vp9',
  vp8: 'vp8',
  mpeg4: 'mpeg4',
  mp4v: 'mpeg4',
  mpeg2video: 'mpeg2video',
  mpeg2: 'mpeg2video',
  mpeg1video: 'mpeg1video',
  mpeg1: 'mpeg1video',
  vc1: 'vc1',
  wmv3: 'vc1',
  wmv: 'vc1',
  mspeg4: 'msmpeg4',
  msmpeg4: 'msmpeg4',
  vvc: 'vvc',
  h266: 'vvc',
  theora: 'theora',
}

/** 音频编码别名归一化 */
const AUDIO_CODEC_ALIASES: Record<string, string> = {
  aac: 'aac',
  mp4a: 'aac',
  mp3: 'mp3',
  mp2: 'mp3',
  ac3: 'ac3',
  eac3: 'eac3',
  ec3: 'eac3',
  opus: 'opus',
  flac: 'flac',
  vorbis: 'vorbis',
  dts: 'dts',
  dca: 'dts',
  dtshd_ma: 'dts',
  dtshd_hra: 'dts',
  truehd: 'truehd',
  mlp: 'truehd',
  pcm: 'pcm',
  pcm_s16le: 'pcm',
  pcm_s24le: 'pcm',
  alac: 'alac',
  wma: 'wma',
  wmav2: 'wma',
  ape: 'ape',
}

/** H.264 各档位探测串（默认 High@4.0） */
const H264_CODEC_STRING = 'avc1.640028'
/** HEVC Main（8bit）与 Main10 的探测串 */
const HEVC_MAIN_CODEC_STRING = 'hvc1.1.6.L93.B0'
const HEVC_MAIN10_CODEC_STRING = 'hvc1.2.4.L120.B0'
const AV1_CODEC_STRING = 'av01.0.08M.08'
const VP9_CODEC_STRING = 'vp09.00.10.08'

/**
 * HEVC 的 10 位（Main10）对很多硬件是另一条能力位：
 * 只支持 Main 的机器在探测 Main 时会返回 supported，
 * 但播放 10bit 片源会失败——所以位深已知时必须探测对应档位。
 */
export function resolveHevcProbeCodec(bitDepth?: number): string {
  return bitDepth !== undefined && bitDepth >= 10 ? HEVC_MAIN10_CODEC_STRING : HEVC_MAIN_CODEC_STRING
}

export function normalizeVideoCodec(codec?: string): string {
  const key = (codec || '').trim().toLowerCase()
  if (!key) {
    return ''
  }
  return VIDEO_CODEC_ALIASES[key] || key
}

export function normalizeAudioCodec(codec?: string): string {
  const key = (codec || '').trim().toLowerCase()
  if (!key) {
    return ''
  }
  return AUDIO_CODEC_ALIASES[key] || key
}

/**
 * 构造用于探测的 codec 字符串。
 * 返回 null 表示该编码没有可用的探测串（判定为不支持）。
 */
export function buildVideoProbeCodec(input: VideoCapabilityInput): string | null {
  const codec = normalizeVideoCodec(input.codec)

  switch (codec) {
    case 'h264':
      return H264_CODEC_STRING
    case 'hevc':
      return resolveHevcProbeCodec(input.bitDepth)
    case 'av1':
      return AV1_CODEC_STRING
    case 'vp9':
      return VP9_CODEC_STRING
    case 'vp8':
      return 'vp8'
    case 'mpeg4':
      return 'mp4v.20.9'
    default:
      // mpeg2video / vc1 / vvc / theora / msmpeg4 … 没有可靠的 WebCodecs 串，
      // 一律交给 canPlayType 兜底（通常判定为不支持，符合事实）
      return null
  }
}

/** 构造用于 canPlayType 的 MIME 串 */
export function buildVideoMimeType(codec: string, container?: string): string {
  const normalized = normalizeVideoCodec(codec)
  const probeCodec = buildVideoProbeCodec({ codec: normalized })
  const base = container === 'webm' ? 'video/webm' : 'video/mp4'

  return probeCodec ? `${base}; codecs="${probeCodec}"` : base
}

/** 音频 canPlayType 用的 MIME 串（尽量贴近浏览器的实际判定口径） */
export function buildAudioMimeType(codec?: string): string | null {
  switch (normalizeAudioCodec(codec)) {
    case 'aac':
      return 'audio/mp4; codecs="mp4a.40.2"'
    case 'mp3':
      return 'audio/mpeg'
    case 'ac3':
      return 'audio/mp4; codecs="ac-3"'
    case 'eac3':
      return 'audio/mp4; codecs="ec-3"'
    case 'opus':
      return 'audio/ogg; codecs="opus"'
    case 'flac':
      return 'audio/mp4; codecs="flac"'
    case 'vorbis':
      return 'audio/ogg; codecs="vorbis"'
    case 'pcm':
      return 'audio/wav'
    case 'alac':
      return 'audio/mp4; codecs="alac"'
    // dts / truehd / wma / ape 等浏览器基本不认，给 null 直接判定不支持
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// 探测实现
// ---------------------------------------------------------------------------

const videoCapabilityCache = new Map<string, DecodingCapability>()
const audioCapabilityCache = new Map<string, DecodingCapability>()

export function clearCapabilityCache(): void {
  videoCapabilityCache.clear()
  audioCapabilityCache.clear()
}

function cacheKey(prefix: string, parts: Array<string | number | undefined>): string {
  return `${prefix}:${parts.map((part) => (part === undefined ? '-' : String(part))).join('|')}`
}

function hasMediaCapabilities(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    !!navigator.mediaCapabilities &&
    typeof navigator.mediaCapabilities.decodingInfo === 'function'
  )
}

function hasVideoDecoder(): boolean {
  return typeof globalThis.VideoDecoder === 'function'
}

/** 供测试注入：jsdom 里没有真实的 canPlayType 行为 */
type CanPlayTypeFn = (mime: string) => string

function getCanPlayType(): CanPlayTypeFn | null {
  if (typeof document === 'undefined') {
    return null
  }
  try {
    const video = document.createElement('video')
    if (typeof video.canPlayType !== 'function') {
      return null
    }
    return (mime: string) => video.canPlayType(mime)
  } catch {
    return null
  }
}

function canPlayTypeSupports(mime: string): boolean {
  const canPlayType = getCanPlayType()
  if (!canPlayType) {
    return false
  }
  try {
    return canPlayType(mime).replace(/no/i, '') !== ''
  } catch {
    return false
  }
}

async function probeViaMediaCapabilities(
  codec: string,
  input: VideoCapabilityInput
): Promise<DecodingCapability | null> {
  if (!hasMediaCapabilities()) {
    return null
  }

  const contentType = `video/mp4; codecs="${codec}"`
  const width = input.width || 1920
  const height = input.height || 1080

  try {
    const info = await navigator.mediaCapabilities.decodingInfo({
      type: 'file',
      video: {
        contentType,
        width,
        height,
        bitrate: input.bitrate || 8_000_000,
        framerate: input.framerate || 30,
      },
    })

    return {
      supported: !!info.supported,
      smooth: !!info.smooth,
      powerEfficient: !!info.powerEfficient,
      source: 'mediaCapabilities',
      probeCodec: codec,
    }
  } catch (error) {
    return {
      supported: false,
      smooth: false,
      powerEfficient: false,
      source: 'mediaCapabilities',
      probeCodec: codec,
      reason: error instanceof Error ? error.message : 'MediaCapabilities 探测异常',
    }
  }
}

async function probeViaVideoDecoder(
  codec: string,
  input: VideoCapabilityInput
): Promise<DecodingCapability | null> {
  if (!hasVideoDecoder()) {
    return null
  }

  // 注意：部分浏览器（如不支持 HEVC 硬解的华为浏览器）会直接抛异常而不是返回 supported:false
  try {
    const config: VideoDecoderConfig = {
      codec,
      codedWidth: input.width || 1920,
      codedHeight: input.height || 1080,
    }
    const result = await globalThis.VideoDecoder.isConfigSupported(config)
    return {
      supported: !!result.supported,
      smooth: !!result.supported,
      powerEfficient: false,
      source: 'videoDecoder',
      probeCodec: codec,
    }
  } catch (error) {
    return {
      supported: false,
      smooth: false,
      powerEfficient: false,
      source: 'videoDecoder',
      probeCodec: codec,
      reason: error instanceof Error ? error.message : 'VideoDecoder 探测异常',
    }
  }
}

/**
 * 探测视频解码能力。
 *
 * 探测顺序：MediaCapabilities → VideoDecoder → canPlayType。
 * 只要前一级给出明确结论就不再往下探测（MediaCapabilities 最可信）。
 */
export async function probeVideoCapability(
  input: VideoCapabilityInput
): Promise<DecodingCapability> {
  const codec = normalizeVideoCodec(input.codec)
  const key = cacheKey('video', [
    codec,
    input.bitDepth,
    // 分辨率与码率只影响 smooth/powerEfficient，按 1080p / 4K 分档缓存即可
    (input.height || 0) >= 2000 ? 'uhd' : 'hd',
  ])

  const cached = videoCapabilityCache.get(key)
  if (cached) {
    return cached
  }

  const probeCodec = buildVideoProbeCodec(input)
  let result: DecodingCapability | null = null

  if (probeCodec) {
    result = await probeViaMediaCapabilities(probeCodec, input)
    if (!result || (!result.supported && result.reason)) {
      // MediaCapabilities 抛错时再尝试 WebCodecs
      result = (await probeViaVideoDecoder(probeCodec, input)) || result
    }
  }

  if (!result) {
    const mime = buildVideoMimeType(codec)
    const supported = canPlayTypeSupports(mime)
    result = {
      supported,
      smooth: supported,
      powerEfficient: false,
      source: 'canPlayType',
      probeCodec: probeCodec || mime,
      reason: supported ? undefined : '浏览器未声明支持该编码',
    }
  }

  result.supported = !!result.supported
  result.smooth = result.supported && !!result.smooth
  videoCapabilityCache.set(key, result)
  return result
}

/** 探测音频解码能力（以 canPlayType 为主，浏览器对音频 codec 的声明相对可信） */
export async function probeAudioCapability(
  input: AudioCapabilityInput
): Promise<DecodingCapability> {
  const codec = normalizeAudioCodec(input.codec)
  const key = cacheKey('audio', [codec, input.channels])

  const cached = audioCapabilityCache.get(key)
  if (cached) {
    return cached
  }

  const mime = buildAudioMimeType(codec)
  let result: DecodingCapability

  if (!mime) {
    result = {
      supported: false,
      smooth: false,
      powerEfficient: false,
      source: 'unsupported-api',
      reason: `浏览器不提供 ${codec || '未知'} 的播放能力`,
    }
  } else if (hasMediaCapabilities()) {
    try {
      const info = await navigator.mediaCapabilities.decodingInfo({
        type: 'file',
        audio: {
          contentType: mime,
          channels: String(input.channels || 2),
          samplerate: input.sampleRate || 48000,
          bitrate: input.bitrate || 192_000,
        },
      })
      result = {
        supported: !!info.supported,
        smooth: !!info.smooth,
        powerEfficient: !!info.powerEfficient,
        source: 'mediaCapabilities',
        probeCodec: mime,
      }
    } catch {
      const supported = canPlayTypeSupports(mime)
      result = {
        supported,
        smooth: supported,
        powerEfficient: false,
        source: 'canPlayType',
        probeCodec: mime,
      }
    }
  } else {
    const supported = canPlayTypeSupports(mime)
    result = {
      supported,
      smooth: supported,
      powerEfficient: false,
      source: 'canPlayType',
      probeCodec: mime,
    }
  }

  audioCapabilityCache.set(key, result)
  return result
}

/**
 * 容器支持度探测。
 * 注意：Chrome 的 canPlayType('video/x-matroska') 长期返回 ''，
 * 但配合 MSE/直连其实能播 MKV 内的 H.264——所以容器这里只做「参考」，
 * 最终能不能直连仍以服务端协商结果为准。
 */
export function probeContainer(container?: string): DecodingCapability {
  const normalized = (container || '').trim().toLowerCase().replace(/^\./, '')
  if (!normalized) {
    return {
      supported: false,
      smooth: false,
      powerEfficient: false,
      source: 'assumed',
      reason: '未提供容器信息',
    }
  }

  const mimeMap: Record<string, string> = {
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    mkv: 'video/x-matroska',
    ts: 'video/mp2t',
    m2ts: 'video/mp2t',
    avi: 'video/x-msvideo',
    flv: 'video/x-flv',
  }

  const mime = mimeMap[normalized]
  if (!mime) {
    return {
      supported: false,
      smooth: false,
      powerEfficient: false,
      source: 'assumed',
      reason: `未知容器 ${normalized}`,
    }
  }

  const supported = canPlayTypeSupports(mime)
  return {
    supported,
    smooth: supported,
    powerEfficient: false,
    source: 'canPlayType',
    probeCodec: mime,
    reason: supported ? undefined : `浏览器未声明支持容器 ${normalized}`,
  }
}

export interface BrowserCapabilitySnapshot {
  mediaCapabilities: boolean
  videoDecoder: boolean
  mediaSource: boolean
  hevc: DecodingCapability
  hevc10bit: DecodingCapability
  h264: DecodingCapability
  av1: DecodingCapability
  vp9: DecodingCapability
}

let snapshotPromise: Promise<BrowserCapabilitySnapshot> | null = null

/**
 * 一次性拿到浏览器关键能力快照（结果会被缓存）。
 * 用于日志、UI 展示与 DeviceProfile 构造。
 */
export function getBrowserCapabilitySnapshot(force = false): Promise<BrowserCapabilitySnapshot> {
  if (force) {
    snapshotPromise = null
    clearCapabilityCache()
  }
  if (!snapshotPromise) {
    snapshotPromise = (async () => {
      const [hevc, hevc10bit, h264, av1, vp9] = await Promise.all([
        probeVideoCapability({ codec: 'hevc', height: 1080, bitDepth: 8 }),
        probeVideoCapability({ codec: 'hevc', height: 1080, bitDepth: 10 }),
        probeVideoCapability({ codec: 'h264', height: 1080 }),
        probeVideoCapability({ codec: 'av1', height: 1080 }),
        probeVideoCapability({ codec: 'vp9', height: 1080 }),
      ])

      return {
        mediaCapabilities: hasMediaCapabilities(),
        videoDecoder: hasVideoDecoder(),
        mediaSource: typeof globalThis.MediaSource === 'function',
        hevc,
        hevc10bit,
        h264,
        av1,
        vp9,
      }
    })()
  }
  return snapshotPromise
}

/**
 * 给日志/关于页用的一行摘要。
 */
export function formatCapabilitySummary(snapshot: BrowserCapabilitySnapshot): string {
  const mark = (capability: DecodingCapability) => (capability.supported ? '✅' : '❌')
  return [
    `H.264 ${mark(snapshot.h264)}`,
    `HEVC ${mark(snapshot.hevc)}`,
    `HEVC10 ${mark(snapshot.hevc10bit)}`,
    `AV1 ${mark(snapshot.av1)}`,
    `VP9 ${mark(snapshot.vp9)}`,
  ].join(' | ')
}
