/**
 * 播放策略决策（纯逻辑，便于单测）
 *
 * 背景：
 *   本项目有两种播放内核
 *     - native   ：video.js + 原生 <video>（服务端直连 / 转码，浏览器自己解码）
 *     - libmedia ：客户端 wasm 软解（libmedia AVPlayer，浏览器解不了的编码由客户端扛）
 *
 *   选择原则（重要）：
 *     1. 能用原生就用原生 —— 硬解更省电、更省客户端 CPU，且没有首帧下载解码器的成本；
 *     2. 只有当浏览器确实解不了这个编码、而服务端又转不动/不愿转时，才用 wasm 软解；
 *     3. 用户手动选择永远优先。
 *
 *   这与站点（uhdnow 之类）不同：它们没有可转码的服务端，所以软解是常态；
 *   我们是 Emby 客户端，软解只应是「兜底」。
 */

export type PlaybackStrategy = 'native' | 'libmedia'

export type PlaybackStrategyPreference = 'auto' | 'native' | 'libmedia'

export interface PlaybackStrategyInput {
  /** 运行时/用户是否启用了 wasm 软解能力 */
  libmediaEnabled: boolean
  /** 用户手动偏好 */
  preference?: PlaybackStrategyPreference
  /** 服务端协商出的播放方法 */
  playMethod?: 'DirectPlay' | 'DirectStream' | 'Transcode'
  /** 片源视频编码（服务端给出），如 hevc / av1 / h264 */
  videoCodec?: string
  /**
   * 浏览器能否原生解码该编码（来自能力探测）。
   * undefined 表示未知 —— 此时按「未知即原生」处理，避免无谓地走软解。
   */
  nativeVideoSupported?: boolean
  /** 服务端是否具备转码能力（supportsTranscoding） */
  serverCanTranscode?: boolean
  /** 是否已经准备好 libmedia 运行时（例如自托管资源可用） */
  libmediaReady?: boolean
}

export interface PlaybackStrategyDecision {
  strategy: PlaybackStrategy
  /** 决策原因，用于日志与「技术详情」展示 */
  reason: string
}

/**
 * 需要客户端软解才播得动的编码（浏览器基本无原生支持）。
 * 注意 HEVC 不在此列：它取决于平台，必须靠能力探测的结果来判定。
 */
export const CODECS_REQUIRING_CLIENT_DECODE = [
  'mpeg2video',
  'mpeg1video',
  'vc1',
  'wmv3',
  'msmpeg4',
  'vvc',
  'h266',
  'theora',
] as const

export function requiresClientDecode(codec?: string): boolean {
  const normalized = (codec || '').trim().toLowerCase()
  if (!normalized) {
    return false
  }
  return (CODECS_REQUIRING_CLIENT_DECODE as readonly string[]).includes(normalized)
}

export function decidePlaybackStrategy(
  input: PlaybackStrategyInput
): PlaybackStrategyDecision {
  const {
    libmediaEnabled,
    preference = 'auto',
    videoCodec,
    nativeVideoSupported,
    serverCanTranscode,
    libmediaReady,
  } = input

  // 1) 用户显式选择
  if (preference === 'native') {
    return { strategy: 'native', reason: '用户手动指定使用原生播放' }
  }

  if (preference === 'libmedia') {
    if (!libmediaEnabled) {
      return { strategy: 'native', reason: '用户希望本地软解，但软解能力未启用' }
    }
    return { strategy: 'libmedia', reason: '用户手动指定使用客户端软解' }
  }

  // 2) 能力未启用 → 原生
  if (!libmediaEnabled) {
    return { strategy: 'native', reason: '客户端软解未启用' }
  }

  // 3) 浏览器原生能解 → 原生（更省电、无额外下载）
  if (nativeVideoSupported === true) {
    return {
      strategy: 'native',
      reason: `浏览器原生支持 ${videoCodec || '该编码'}，无需软解`,
    }
  }

  // 4) 浏览器明确解不了
  const definitelyUnsupported =
    nativeVideoSupported === false || requiresClientDecode(videoCodec)

  if (!definitelyUnsupported) {
    // 未知能力：优先原生，避免为了不确定的收益付软解成本
    return {
      strategy: 'native',
      reason: `无法确认 ${videoCodec || '该编码'} 的原生支持情况，先走原生`,
    }
  }

  // 5) 已经知道浏览器解不了：软解资源没就绪就退回原生（由服务端兜底）
  if (libmediaReady === false) {
    return {
      strategy: 'native',
      reason: `浏览器不支持 ${videoCodec || '该编码'}，但客户端软解资源尚未就绪，退回原生`,
    }
  }

  // 6) 用客户端软解。
  //    注意：libmediaEnabled 是显式开关（默认关闭），用户打开就是希望用它，
  //    因此这里不再因为「服务端也能转码」而退回 —— 那会让弱服务器场景失去意义。
  return {
    strategy: 'libmedia',
    reason: serverCanTranscode
      ? `浏览器不支持 ${videoCodec || '该编码'}，使用客户端软解（服务端亦可转码，但已启用本地解码）`
      : `服务端无法转码且浏览器不支持 ${videoCodec || '该编码'}，只能客户端软解`,
  }
}
