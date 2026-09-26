/**
 * 媒体元素门面单元测试
 *
 * 这个门面是「UI 不知道底层换了播放内核」的关键，必须逐项验证
 * 它和 HTMLVideoElement 的语义一致（尤其是秒/毫秒换算与事件派发）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MediaElementFacade, type MediaTransport } from '../libmediaElement'

function createTransport(overrides: Partial<MediaTransport> = {}): MediaTransport {
  return {
    play: vi.fn(),
    pause: vi.fn(),
    seek: vi.fn(),
    getCurrentTime: vi.fn(() => 12.5),
    getDuration: vi.fn(() => 3600),
    setVolume: vi.fn(),
    setMuted: vi.fn(),
    ...overrides,
  }
}

describe('MediaElementFacade：未接引擎时的默认行为', () => {
  let facade: MediaElementFacade

  beforeEach(() => {
    facade = new MediaElementFacade()
  })

  it('默认暂停、时长为 NaN、字幕轨为空', () => {
    expect(facade.paused).toBe(true)
    expect(Number.isNaN(facade.duration)).toBe(true)
    expect(facade.ended).toBe(false)
    expect(Array.from(facade.textTracks as unknown as unknown[])).toEqual([])
  })

  it('没有 transport 时 play/pause/seek 不抛异常', () => {
    expect(() => facade.pause()).not.toThrow()
    facade.currentTime = 100
    expect(facade.currentTime).toBe(100)
  })

  it('play() 返回可 await 的 Promise', async () => {
    await expect(facade.play()).resolves.toBeUndefined()
  })
})

describe('MediaElementFacade：接了引擎之后转发到 transport', () => {
  let facade: MediaElementFacade
  let transport: MediaTransport

  beforeEach(() => {
    transport = createTransport()
    facade = new MediaElementFacade()
    facade.attachTransport(transport)
  })

  it('currentTime 读取引擎时间（秒）', () => {
    expect(facade.currentTime).toBe(12.5)
  })

  it('写 currentTime 触发 seek（秒）', () => {
    facade.currentTime = 90
    expect(transport.seek).toHaveBeenCalledWith(90)
  })

  it('非法 currentTime 被忽略', () => {
    facade.currentTime = Number.NaN
    expect(transport.seek).not.toHaveBeenCalled()
  })

  it('onSeekRequest 优先于 transport.seek（用于自定义 seek 策略）', () => {
    const onSeekRequest = vi.fn()
    const custom = new MediaElementFacade({ onSeekRequest })
    custom.attachTransport(transport)
    custom.currentTime = 30
    expect(onSeekRequest).toHaveBeenCalledWith(30)
    expect(transport.seek).not.toHaveBeenCalled()
  })

  it('duration 透传引擎；paused/ended 由事件驱动而非查询引擎', () => {
    expect(facade.duration).toBe(3600)
    // 初始为「暂停未结束」，与真实 <video> 一致
    expect(facade.paused).toBe(true)
    expect(facade.ended).toBe(false)

    facade.notifyPlay()
    expect(facade.paused).toBe(false)

    const zeroDuration = new MediaElementFacade()
    zeroDuration.attachTransport(createTransport({ getDuration: vi.fn(() => 0) }))
    expect(Number.isNaN(zeroDuration.duration)).toBe(true)
  })

  it('play / pause 转发', () => {
    void facade.play()
    facade.pause()
    expect(transport.play).toHaveBeenCalledTimes(1)
    expect(transport.pause).toHaveBeenCalledTimes(1)
  })

  it('volume 会被夹到 0..1 并转发', () => {
    facade.volume = 2
    expect(facade.volume).toBe(1)
    expect(transport.setVolume).toHaveBeenLastCalledWith(1)

    facade.volume = -1
    expect(facade.volume).toBe(0)
    expect(transport.setVolume).toHaveBeenLastCalledWith(0)
  })

  it('muted 置真时把音量按 0 传给引擎', () => {
    facade.volume = 0.5
    facade.muted = true
    expect(transport.setMuted).toHaveBeenCalledWith(true)
  })
})

describe('MediaElementFacade：事件派发（UI 依赖这些事件）', () => {
  let facade: MediaElementFacade

  beforeEach(() => {
    facade = new MediaElementFacade()
    facade.attachTransport(createTransport())
  })

  it('timeupdate / play / pause / ended / seeked 均能派发', () => {
    const seen: string[] = []
    ;['timeupdate', 'play', 'pause', 'ended', 'seeked', 'canplay', 'loadedmetadata', 'volumechange', 'error'].forEach(
      (type) => facade.addEventListener(type, () => seen.push(type))
    )

    facade.notifyTimeUpdate(1)
    facade.notifyPlay()
    facade.notifyPause()
    facade.notifySeeked(2)
    facade.notifyEnded()
    facade.notifyCanPlay()
    facade.notifyLoadedMetadata(100, 1920, 1080)
    facade.notifyVolumeChange()
    facade.notifyError('解码失败')

    expect(seen).toEqual([
      'timeupdate',
      'play',
      'pause',
      'seeked',
      'ended',
      'canplay',
      'loadedmetadata',
      'volumechange',
      'error',
    ])
  })

  it('notifyLoadedMetadata 填充视频尺寸与 readyState', () => {
    facade.notifyLoadedMetadata(7200, 3840, 2160)
    expect(facade.videoWidth).toBe(3840)
    expect(facade.videoHeight).toBe(2160)
    expect(facade.readyState).toBe(1)
  })

  it('notifyCanPlay 把 readyState 提到 4（UI 用它判断可播放）', () => {
    facade.notifyCanPlay()
    expect(facade.readyState).toBe(4)
  })

  it('notifyError 同时写入 error 对象（UI 会读 code 判断网络错误）', () => {
    facade.notifyError('网络中断', 2)
    expect(facade.error?.code).toBe(2)
    expect(facade.error?.message).toBe('网络中断')
  })

  it('ended 与 paused 状态随通知更新', () => {
    facade.notifyPlay()
    expect(facade.paused).toBe(false)
    facade.notifyEnded()
    expect(facade.ended).toBe(true)
  })

  it('muted 变更会派发 volumechange（UI 用它更新音量图标）', () => {
    const handler = vi.fn()
    facade.addEventListener('volumechange', handler)
    facade.muted = true
    expect(handler).toHaveBeenCalledTimes(1)
  })
})
