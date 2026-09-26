/**
 * 弹幕集数匹配测试
 *
 * 回归背景（真实故障）：匹配器原先只能靠正则从**剧集标题**里抠集数
 * （/第?(\d+)[集话話]/）。而 danmu_api 返回的 episodeTitle 常常不含「第N集/话」，
 * 结果永远匹配不到 → 静默回落到第一集，即"看第几集都加载第一集的弹幕"。
 *
 * 现在改为三级策略：标题 → episodeNumber 字段 → 连续编号时的数组下标。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearResolvedKeywordCache,
  DanmakuMatcher,
  extractEpisodeNumberFromTitle,
} from '../danmakuMatcher'
import type { DanmakuApiClient } from '@/services/api/danmakuClient'
import type { MediaItem } from '@/types/emby'
import type { DanmakuAnimeResult } from '@/types/danmaku'

function createClient(episodes: DanmakuAnimeResult['episodes']): DanmakuApiClient {
  const anime: DanmakuAnimeResult = {
    animeId: 'anime-1',
    animeTitle: '测试动画',
    type: 'tvseries',
    typeDescription: '动漫',
    episodes,
  }
  return {
    searchAnime: vi.fn(async () => [anime]),
    getBangumi: vi.fn(async () => anime),
  } as unknown as DanmakuApiClient
}

function createEpisodeItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'item-1',
    name: '第3集',
    type: 'Episode',
    mediaType: 'Video',
    seriesName: '测试动画',
    indexNumber: 3,
    ...overrides,
  } as MediaItem
}

describe('extractEpisodeNumberFromTitle', () => {
  it('识别常见中文集数写法（含空格）', () => {
    expect(extractEpisodeNumberFromTitle('第1集')).toBe(1)
    expect(extractEpisodeNumberFromTitle('第 12 话')).toBe(12)
    expect(extractEpisodeNumberFromTitle('第3回')).toBe(3)
  })

  it('识别 EP / Episode 写法', () => {
    expect(extractEpisodeNumberFromTitle('EP01')).toBe(1)
    expect(extractEpisodeNumberFromTitle('E12 标题')).toBe(12)
    expect(extractEpisodeNumberFromTitle('Episode 3')).toBe(3)
  })

  it('识别前缀数字写法', () => {
    expect(extractEpisodeNumberFromTitle('01 - 标题')).toBe(1)
    expect(extractEpisodeNumberFromTitle('[02] 标题')).toBe(2)
    expect(extractEpisodeNumberFromTitle('03.标题')).toBe(3)
  })

  it('没有集数信息时返回 null', () => {
    expect(extractEpisodeNumberFromTitle('无标题')).toBeNull()
    expect(extractEpisodeNumberFromTitle('')).toBeNull()
    expect(extractEpisodeNumberFromTitle(undefined)).toBeNull()
  })
})

describe('DanmakuMatcher 集数匹配', () => {
  it('标题不含集数时，靠 episodeNumber 字段匹配（原先会错误回落到第一集）', async () => {
    const client = createClient([
      { episodeId: 'ep-1', episodeTitle: '无标题', episodeNumber: '1' },
      { episodeId: 'ep-2', episodeTitle: '无标题', episodeNumber: '2' },
      { episodeId: 'ep-3', episodeTitle: '无标题', episodeNumber: '3' },
    ])
    const matcher = new DanmakuMatcher(client)

    const result = await matcher.matchDanmaku(createEpisodeItem({ indexNumber: 3 }))

    expect(result?.episodeId).toBe('ep-3')
  })

  it('标题带「第 N 话」时按标题匹配', async () => {
    const client = createClient([
      { episodeId: 'ep-1', episodeTitle: '第 1 话 起点' },
      { episodeId: 'ep-2', episodeTitle: '第 2 话 转折' },
    ])
    const matcher = new DanmakuMatcher(client)

    const result = await matcher.matchDanmaku(createEpisodeItem({ indexNumber: 2 }))
    expect(result?.episodeId).toBe('ep-2')
  })

  it('标题与字段都没有集数、但编号连续时按数组下标兜底', async () => {
    const client = createClient([
      { episodeId: 'ep-1', episodeTitle: '无标题' },
      { episodeId: 'ep-2', episodeTitle: '无标题' },
      { episodeId: 'ep-3', episodeTitle: '无标题' },
    ])
    const matcher = new DanmakuMatcher(client)

    const result = await matcher.matchDanmaku(createEpisodeItem({ indexNumber: 2 }))
    expect(result?.episodeId).toBe('ep-2')
  })

  it('编号不连续（只收录第 5、10 集）时不按下标错位匹配', async () => {
    const client = createClient([
      { episodeId: 'ep-5', episodeTitle: '无标题', episodeNumber: '5' },
      { episodeId: 'ep-10', episodeTitle: '无标题', episodeNumber: '10' },
    ])
    const matcher = new DanmakuMatcher(client)

    // 请求第 3 集：不该错误地拿到第 5 集，应回落第一集
    const result = await matcher.matchDanmaku(createEpisodeItem({ indexNumber: 3 }))
    expect(result?.episodeId).toBe('ep-5')

    // 而请求第 10 集必须精确命中
    const exact = await matcher.matchDanmaku(createEpisodeItem({ indexNumber: 10 }))
    expect(exact?.episodeId).toBe('ep-10')
  })

  it('indexNumber 缺失时从剧集名称提取集数', async () => {
    const client = createClient([
      { episodeId: 'ep-1', episodeTitle: '无标题', episodeNumber: '1' },
      { episodeId: 'ep-2', episodeTitle: '无标题', episodeNumber: '2' },
    ])
    const matcher = new DanmakuMatcher(client)

    const result = await matcher.matchDanmaku(
      createEpisodeItem({ indexNumber: undefined, name: '第02集 标题' })
    )
    expect(result?.episodeId).toBe('ep-2')
  })

  it('电影没有集数概念，使用第一个条目', async () => {
    const client = createClient([{ episodeId: 'movie-1', episodeTitle: '正片' }])
    const matcher = new DanmakuMatcher(client)

    const result = await matcher.matchDanmaku(
      createEpisodeItem({ type: 'Movie', name: '测试电影', indexNumber: undefined })
    )
    expect(result?.episodeId).toBe('movie-1')
  })

  it('服务端没有剧集列表时退回用动画 ID', async () => {
    const client = createClient([])
    const matcher = new DanmakuMatcher(client)

    const result = await matcher.matchDanmaku(createEpisodeItem())
    expect(result?.episodeId).toBe('anime-1')
  })
})

describe('搜索关键词级联（真实片名带噪音的场景）', () => {
  beforeEach(() => {
    // 关键词命中结果会缓存在模块级 Map 里，用例之间要清掉
    clearResolvedKeywordCache()
  })

  /** 真实案例：媒体库里的剧名带着年份、中文括号分类标签和来源后缀 */
  const NOISY_NAME = '夏花(2023) 【国产剧】 from tencent'

  function createRecordingClient(workingKeyword: string) {
    const searchAnime = vi.fn(async (keyword: string) =>
      keyword === workingKeyword
        ? [
            {
              animeId: '4133429',
              animeTitle: '夏花(2023)【国产剧】from tencent',
              type: 'tvseries',
              typeDescription: '国产剧',
              episodes: [
                { episodeId: 'ep-1', episodeTitle: '无标题', episodeNumber: '1' },
                { episodeId: 'ep-2', episodeTitle: '无标题', episodeNumber: '2' },
              ],
            },
          ]
        : []
    )
    const client = {
      searchAnime,
      getBangumi: vi.fn(async () => ({
        animeId: '4133429',
        animeTitle: '夏花(2023)【国产剧】from tencent',
        type: 'tvseries',
        typeDescription: '国产剧',
        episodes: [
          { episodeId: 'ep-1', episodeTitle: '无标题', episodeNumber: '1' },
          { episodeId: 'ep-2', episodeTitle: '无标题', episodeNumber: '2' },
        ],
      })),
    } as unknown as DanmakuApiClient
    return { client, searchAnime }
  }

  it('原始片名搜不到时，逐级放宽到「只剩标题」并命中', async () => {
    // 只有「夏花」能搜到（与真实接口行为一致：多一个字就 0 结果）
    const { client, searchAnime } = createRecordingClient('夏花')
    const matcher = new DanmakuMatcher(client)

    const result = await matcher.matchDanmaku(
      createEpisodeItem({ seriesName: NOISY_NAME, name: NOISY_NAME, indexNumber: 2 })
    )

    // 三个候选依次尝试：原始 → 去括号 → 去标签
    expect(searchAnime.mock.calls.map((c) => c[0])).toEqual([
      NOISY_NAME,
      '夏花 from tencent',
      '夏花',
    ])
    expect(result?.episodeId).toBe('ep-2')
  })

  it('原始关键词就能搜到时只请求一次', async () => {
    const { client, searchAnime } = createRecordingClient(NOISY_NAME)
    const matcher = new DanmakuMatcher(client)

    await matcher.matchDanmaku(createEpisodeItem({ seriesName: NOISY_NAME, name: NOISY_NAME }))

    expect(searchAnime).toHaveBeenCalledTimes(1)
    expect(searchAnime.mock.calls[0][0]).toBe(NOISY_NAME)
  })

  it('所有候选都搜不到时返回 null，且不抛异常', async () => {
    const { client, searchAnime } = createRecordingClient('（都搜不到）')
    const matcher = new DanmakuMatcher(client)

    const result = await matcher.matchDanmaku(
      createEpisodeItem({ seriesName: NOISY_NAME, name: NOISY_NAME })
    )

    expect(result).toBeNull()
    expect(searchAnime.mock.calls.length).toBeGreaterThan(1)
  })

  it('剧名过短（1 个字）时不发起无意义的搜索', async () => {
    const { client, searchAnime } = createRecordingClient('x')
    const matcher = new DanmakuMatcher(client)

    const result = await matcher.matchDanmaku(createEpisodeItem({ seriesName: '剧', name: '剧' }))

    // 候选被长度过滤掉 → 直接返回，不请求
    expect(searchAnime).not.toHaveBeenCalled()
    expect(result).toBeNull()
  })

  it('只剩括号噪音时最多尝试一次（去括号后为空，不再重复请求）', async () => {
    const { client, searchAnime } = createRecordingClient('x')
    const matcher = new DanmakuMatcher(client)

    const result = await matcher.matchDanmaku(
      createEpisodeItem({ seriesName: '【国产剧】', name: '【国产剧】' })
    )

    expect(searchAnime).toHaveBeenCalledTimes(1)
    expect(searchAnime.mock.calls[0][0]).toBe('【国产剧】')
    expect(result).toBeNull()
  })
})
