/**
 * libmedia 播放引擎（客户端 wasm 软解）
 *
 * 定位：**兜底**能力，不是默认路径。
 *   服务端能转码、浏览器能硬解时，原生播放永远更省电、首帧更快；
 *   只有当「浏览器解不了这个编码」且「服务端转不动 / 不愿转」时，
 *   才用客户端 wasm 软解顶上（典型：弱 NAS + HEVC 片源 + 无 HEVC 硬解的 Chrome）。
 *
 * 接入方式（与 uhdnow 等站点一致）：**运行时加载自托管的预打包产物**，
 * 不走 npm 依赖、不改构建链：
 *   - avplayer.js 是自包含 UMD（约 585 KB），挂到 window.AVPlayer；
 *   - 解码器 wasm 按需从 wasmBaseUrl 拉取（每个 1~2 MiB，站点侧 immutable 长缓存）；
 *   - 默认走官方 jsDelivr 兜底地址；自托管时把 VITE_LIBMEDIA_ASSET_BASE 指向
 *     /player-runtime（由 tools/sync-player-runtime.mjs --libmedia 生成）。
 *
 * 许可证（务必知悉）：
 *   libmedia 的 JS 为 LGPL-3.0-or-later，但其预编译解码器 wasm 是
 *   `--enable-gpl --enable-version3` 构建的 FFmpeg 产物（GPLv3-or-later）。
 *   自托管 = 在你的部署里分发 GPL 软件；走 CDN 则是用户浏览器直接向第三方取。
 *   无论哪种，商用/闭源分发前请自行确认合规。
 */
import { runtimeConfig } from '@/config/runtimeConfig'
import { MediaElementFacade, asVideoElement, type MediaTransport } from './libmediaElement'

/** libmedia 官方兜底 CDN（版本号写死，官方明确警告不要用 @latest） */
export const DEFAULT_LIBMEDIA_BASE =
  'https://cdn.jsdelivr.net/gh/zhaohappy/libmedia@v1.3.1/dist'

export function resolveLibmediaAssetBase(): string {
  return runtimeConfig.libmediaAssetBase || DEFAULT_LIBMEDIA_BASE
}

// ---------------------------------------------------------------------------
// libmedia AVPlayer 的最小类型描述（只声明我们用到的部分）
// ---------------------------------------------------------------------------

interface LibmediaAVPlayerInstance {
  load(source: string, options?: Record<string, unknown>): Promise<void>
  play(): Promise<void>
  pause(): Promise<void>
  seek(timestampMs: number): Promise<void>
  stop(noEvent?: boolean): Promise<void>
  destroy(): Promise<void>
  readonly currentTime: number
  getDuration(): number
  getVolume(): number
  setVolume(volume: number, force?: boolean): void
  setSubtitleDelay(delay: number): void
  isMSE(): boolean
  isMediaStreamMode(): boolean
  getStatus(): number
  on(event: string, listener: (...args: unknown[]) => void): unknown
}

type LibmediaAVPlayerConstructor = new (options: Record<string, unknown>) => LibmediaAVPlayerInstance

function getPlayerConstructor(): LibmediaAVPlayerConstructor | null {
  const globalObject = globalThis as unknown as { AVPlayer?: LibmediaAVPlayerConstructor }
  return globalObject.AVPlayer ?? null
}

/** 运行时是否已经加载过 */
export function isLibmediaRuntimeLoaded(): boolean {
  return getPlayerConstructor() !== null
}

let runtimePromise: Promise<void> | null = null

/**
 * 加载 libmedia 运行时脚本（幂等，失败会被缓存以便重试时为 null 重置）。
 */
export function loadLibmediaRuntime(base = resolveLibmediaAssetBase()): Promise<void> {
  if (isLibmediaRuntimeLoaded()) {
    return Promise.resolve()
  }

  if (runtimePromise) {
    return runtimePromise
  }

  runtimePromise = new Promise<void>((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('当前环境没有 document，无法加载 libmedia'))
      return
    }

    const script = document.createElement('script')
    script.src = `${base.replace(/\/+$/, '')}/avplayer/avplayer.js`
    script.async = true
    script.crossOrigin = 'anonymous'
    script.dataset.libmediaRuntime = 'true'

    script.onload = () => {
      if (isLibmediaRuntimeLoaded()) {
        resolve()
      } else {
        runtimePromise = null
        reject(new Error('libmedia 脚本已加载但未暴露 AVPlayer'))
      }
    }
    script.onerror = () => {
      runtimePromise = null
      reject(new Error(`libmedia 运行时加载失败：${script.src}`))
    }

    document.head.appendChild(script)
  })

  return runtimePromise
}

// ---------------------------------------------------------------------------
// 播放实例
// ---------------------------------------------------------------------------

export interface LibmediaPlaybackOptions {
  /** libmedia 渲染画布的挂载点 */
  container: HTMLDivElement
  url: string
  startTimeSeconds?: number
  /** 强制走软解（关闭 WebCodecs 硬解），用于排查/对比 */
  forceSoftwareDecode?: boolean
  /** 首帧预加载时长（秒），站点用 20 */
  preLoadTime?: number
}

export interface LibmediaPlaybackHandle {
  facade: MediaElementFacade
  /** 供 UI 当作 <video> 使用 */
  videoElement: HTMLVideoElement
  /** 实际走的管线：true=原生 <video>+MSE，false=canvas（WebCodecs/wasm） */
  isMSE(): boolean
  /** 当前是否走 wasm 软解（非 MSE 且非 WebCodecs 硬解时） */
  isSoftwareDecode(): boolean
  /** 时长（秒），未知时为 NaN */
  getDurationSeconds(): number
  /** 最近一次解码器/管线日志 */
  getPipelineInfo(): Record<string, unknown>
  destroy(): Promise<void>
}

/** 时间推进的安全网：libmedia 的 time 事件若稀疏，进度条会卡住 */
const TIME_SAFETY_INTERVAL_MS = 1000

export async function createLibmediaPlayback(
  options: LibmediaPlaybackOptions
): Promise<LibmediaPlaybackHandle> {
  await loadLibmediaRuntime()

  const AVPlayer = getPlayerConstructor()
  if (!AVPlayer) {
    throw new Error('libmedia 运行时不可用')
  }

  const { container, url, startTimeSeconds = 0, forceSoftwareDecode = false, preLoadTime = 20 } = options

  const facade = new MediaElementFacade()
  facade.src = url
  facade.currentSrc = url

  // 引擎自己创建内层容器，避免与既有 DOM 结构耦合
  const stage = document.createElement('div')
  stage.style.position = 'absolute'
  stage.style.inset = '0'
  stage.style.width = '100%'
  stage.style.height = '100%'
  container.appendChild(stage)

  let softwareDecode = forceSoftwareDecode
  let destroyed = false

  const player = new AVPlayer({
    container: stage,
    wasmBaseUrl: resolveLibmediaAssetBase(),
    // 硬解/WebCodecs 优先，失败时 libmedia 内部会回落到 wasm 软解
    enableHardware: !forceSoftwareDecode,
    enableWebCodecs: !forceSoftwareDecode,
    // 多线程需要 SharedArrayBuffer（COOP/COEP）；不可用时 libmedia 会自动降级单线程
    enableWorker: typeof SharedArrayBuffer !== 'undefined',
    enableAudioWorklet: true,
    preLoadTime,
    // 字幕：ASS/SSA 交给 libmedia 内置的 libass 渲染
    subtitleRenderer: 'auto',
  })

  const transport: MediaTransport = {
    play: () => {
      void player.play()
    },
    pause: () => {
      void player.pause()
    },
    seek: (seconds) => {
      void player.seek(Math.round(seconds * 1000))
    },
    getCurrentTime: () => {
      const ms = player.currentTime
      return Number.isFinite(ms) ? ms / 1000 : 0
    },
    getDuration: () => {
      const ms = player.getDuration()
      return Number.isFinite(ms) ? ms / 1000 : Number.NaN
    },
    setVolume: (volume) => {
      player.setVolume(volume)
    },
    setMuted: (muted) => {
      if (muted) {
        player.setVolume(0, true)
      } else {
        player.setVolume(facade.volume, true)
      }
    },
  }

  facade.attachTransport(transport)

  const pushTime = () => {
    const seconds = transport.getCurrentTime()
    facade.notifyTimeUpdate(seconds, transport.getDuration())
  }

  const safetyTimer = window.setInterval(() => {
    if (!destroyed) {
      pushTime()
    }
  }, TIME_SAFETY_INTERVAL_MS)

  player.on('loaded', () => {
    facade.notifyLoadedMetadata(transport.getDuration())
    facade.notifyCanPlay()
  })
  player.on('playing', () => facade.notifyPlay())
  player.on('paused', () => facade.notifyPause())
  player.on('ended', () => facade.notifyEnded())
  player.on('time', () => pushTime())
  player.on('seeked', () => {
    pushTime()
    facade.notifySeeked(transport.getCurrentTime())
  })
  player.on('volumeChange', () => facade.notifyVolumeChange())
  player.on('firstVideoRendered', () => facade.notifyCanPlay())
  player.on('error', (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    facade.notifyError(`libmedia 播放错误：${message}`)
  })

  try {
    await player.load(url)
    if (startTimeSeconds > 0) {
      await player.seek(Math.round(startTimeSeconds * 1000))
    }
    softwareDecode = !player.isMSE() && forceSoftwareDecode
  } catch (error) {
    facade.notifyError(error instanceof Error ? error.message : 'libmedia 加载失败')
    throw error
  }

  return {
    facade,
    videoElement: asVideoElement(facade),
    isMSE: () => player.isMSE(),
    isSoftwareDecode: () => softwareDecode,
    getDurationSeconds: () => transport.getDuration(),
    getPipelineInfo: () => ({
      isMSE: player.isMSE(),
      mediaStreamMode: player.isMediaStreamMode(),
      status: player.getStatus(),
      assetBase: resolveLibmediaAssetBase(),
    }),
    async destroy() {
      if (destroyed) {
        return
      }
      destroyed = true
      window.clearInterval(safetyTimer)
      try {
        await player.destroy()
      } catch {
        // 忽略销毁期异常
      }
      stage.remove()
    },
  }
}
