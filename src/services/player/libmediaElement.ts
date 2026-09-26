/**
 * 媒体元素门面（Media Element Facade）
 *
 * 目的：
 *   现有播放 UI（VideoPlayer.tsx，约 2000 行）与弹幕、进度上报都直接操作
 *   `HTMLVideoElement`：读 `currentTime`/`duration`/`paused`，写 `currentTime` 做 seek，
 *   并监听 timeupdate / play / pause / ended / seeked 等事件。
 *
 *   而 libmedia 的 wasm 软解路径把画面渲染到 canvas（`<video>` 只是承载
 *   MediaStream，`currentTime` 不再是文件时间轴），直接改 UI 风险极高。
 *
 *   这里实现一个「行为等价于 <video> 的最小门面」：UI 完全不知道底层换了内核。
 *   只用到了 19 个成员（8 个事件 + 11 个属性/方法），见 VideoPlayer 的静态检查结果。
 *
 * 单位约定：
 *   - 对外（HTMLVideoElement 语义）：秒
 *   - 对引擎（libmedia）：毫秒
 *   转换只发生在这一层。
 */

/** 门面依赖的底层传输能力（由 libmedia 引擎实现） */
export interface MediaTransport {
  play(): void
  pause(): void
  seek(seconds: number): void
  getCurrentTime(): number
  getDuration(): number
  /** 0..1 */
  setVolume(volume: number): void
  setMuted(muted: boolean): void
}

export const FACADE_EVENTS = [
  'play',
  'pause',
  'timeupdate',
  'seeked',
  'ended',
  'loadedmetadata',
  'canplay',
  'volumechange',
  'error',
] as const

export type FacadeEvent = (typeof FACADE_EVENTS)[number]

/**
 * 最小可用的 `<video>` 替身。
 *
 * 注意：这里刻意不继承 HTMLElement —— 它不需要进 DOM（画面由引擎自己渲染），
 * 只需要能被 UI 当作 video 元素读写、并派发事件。
 */
export class MediaElementFacade extends EventTarget {
  private transport: MediaTransport | null = null
  private readonly onSeekRequest?: (seconds: number) => void

  private currentTimeSeconds = 0
  private durationSeconds = Number.NaN
  private pausedState = true
  private endedState = false
  private volumeValue = 1
  private mutedValue = false

  videoWidth = 0
  videoHeight = 0
  readyState = 0
  networkState = 1
  error: MediaError | null = null
  src = ''
  currentSrc = ''
  /** 字幕由 libass / libmedia 自行渲染，这里始终为空，避免 UI 走 textTracks 分支 */
  readonly textTracks: TextTrackList = [] as unknown as TextTrackList

  constructor(options: { onSeekRequest?: (seconds: number) => void } = {}) {
    super()
    this.onSeekRequest = options.onSeekRequest
  }

  /** 由引擎在初始化后注入 */
  attachTransport(transport: MediaTransport): void {
    this.transport = transport
  }

  // --- HTMLVideoElement 语义的属性 ---

  get currentTime(): number {
    return this.transport ? this.transport.getCurrentTime() : this.currentTimeSeconds
  }

  set currentTime(seconds: number) {
    if (!Number.isFinite(seconds)) {
      return
    }
    this.currentTimeSeconds = seconds
    if (this.onSeekRequest) {
      this.onSeekRequest(seconds)
      return
    }
    this.transport?.seek(seconds)
  }

  get duration(): number {
    if (this.transport) {
      const duration = this.transport.getDuration()
      return Number.isFinite(duration) && duration > 0 ? duration : Number.NaN
    }
    return this.durationSeconds
  }

  /**
   * paused / ended 由引擎事件驱动（notifyPlay / notifyPause / notifyEnded）。
   * 不再每次去问引擎：一是避免状态漂移，二是与真实 <video> 的语义一致。
   */
  get paused(): boolean {
    return this.pausedState
  }

  get ended(): boolean {
    return this.endedState
  }

  get volume(): number {
    return this.volumeValue
  }

  set volume(value: number) {
    this.volumeValue = Math.max(0, Math.min(1, value))
    this.transport?.setVolume(this.mutedValue ? 0 : this.volumeValue)
  }

  get muted(): boolean {
    return this.mutedValue
  }

  set muted(value: boolean) {
    this.mutedValue = value
    this.transport?.setMuted(value)
    this.dispatch('volumechange')
  }

  // --- HTMLVideoElement 语义的方法 ---

  play(): Promise<void> {
    try {
      this.transport?.play()
      return Promise.resolve()
    } catch (error) {
      return Promise.reject(error)
    }
  }

  pause(): void {
    this.transport?.pause()
  }

  /** 门面不需要真正 load（引擎负责），保留接口给既有调用方 */
  load(): void {
    // no-op
  }

  canPlayType(): string {
    return ''
  }

  // --- 由引擎调用的通知入口 ---

  /** 引擎时间推进 */
  notifyTimeUpdate(seconds: number, durationSeconds?: number): void {
    this.currentTimeSeconds = seconds
    if (durationSeconds !== undefined && Number.isFinite(durationSeconds)) {
      this.durationSeconds = durationSeconds
    }
    this.dispatch('timeupdate')
  }

  notifyLoadedMetadata(durationSeconds: number, width = 0, height = 0): void {
    if (Number.isFinite(durationSeconds)) {
      this.durationSeconds = durationSeconds
    }
    this.videoWidth = width
    this.videoHeight = height
    this.readyState = 1
    this.dispatch('loadedmetadata')
  }

  notifyCanPlay(): void {
    this.readyState = 4
    this.dispatch('canplay')
  }

  notifyPlay(): void {
    this.pausedState = false
    this.endedState = false
    this.dispatch('play')
  }

  notifyPause(): void {
    this.pausedState = true
    this.dispatch('pause')
  }

  notifySeeked(seconds?: number): void {
    if (seconds !== undefined) {
      this.currentTimeSeconds = seconds
    }
    this.dispatch('seeked')
  }

  notifyEnded(): void {
    this.endedState = true
    this.pausedState = true
    this.dispatch('ended')
  }

  notifyError(message: string, code = 4): void {
    this.error = { code, message } as MediaError
    this.dispatch('error')
  }

  notifyVolumeChange(): void {
    this.dispatch('volumechange')
  }

  private dispatch(type: FacadeEvent): void {
    this.dispatchEvent(new Event(type))
  }
}

/** 便于调用方按 video 元素使用（真实实例不是 HTMLVideoElement） */
export function asVideoElement(facade: MediaElementFacade): HTMLVideoElement {
  return facade as unknown as HTMLVideoElement
}
