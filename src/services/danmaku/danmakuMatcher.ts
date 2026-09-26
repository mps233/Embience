/**
 * 弹幕匹配服务
 * 
 * 根据视频标题、剧集信息、年份等智能匹配弹幕内容
 */

import type { MediaItem } from '@/types/emby'
import type { DanmakuAnimeResult, DanmakuEpisodeResult } from '@/types/danmaku'
import type { DanmakuApiClient } from '@/services/api/danmakuClient'

/**
 * 弹幕匹配结果
 */
export interface DanmakuMatchResult {
  /** 剧集 ID（用于获取弹幕） */
  episodeId: string
  /** 动画标题 */
  animeTitle: string
  /** 剧集标题 */
  episodeTitle: string
}

/**
 * 从剧集标题里提取集数。
 *
 * 覆盖常见形式：「第1集 / 第 12 话 / 第3回」「EP01 / Episode 3」「01 - 标题 / [01] 标题」。
 * 取第一个命中的模式，数字需为正且不超过 4 位（避免把年份之类当成集数）。
 */
export function extractEpisodeNumberFromTitle(title?: string): number | null {
  if (!title) {
    return null
  }

  const text = title.trim()
  const patterns = [
    /第\s*(\d{1,4})\s*[集话話回]/, // 第1集 / 第 12 话 / 第3回
    /\bE(?:P(?:ISODE)?)?\s*[-_.]?\s*(\d{1,4})\b/i, // E12 / EP01 / Episode 3
    /^\s*[[【(]?\s*(\d{1,4})\s*[\]】)]?\s*[-_.、:：\s]/ // 01 - 标题 / [01] 标题 / 01 标题
  ]

  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (!match) {
      continue
    }
    const value = Number.parseInt(match[1], 10)
    if (Number.isFinite(value) && value > 0 && value < 10000) {
      return value
    }
  }

  return null
}

/**
 * 记录「剧名 → 最终命中的搜索关键词」。
 *
 * danmu_api 是按分钟计数的限流（连续快速请求会 429），
 * 带噪音的剧名每次都要试 3 个关键词，同一部剧每集都重跑一遍太浪费；
 * 记住命中结果后，后续集数第一次就能命中。
 */
const resolvedKeywordCache = new Map<string, string>()

/** 清空关键词缓存（主要给测试用，避免用例之间互相影响） */
export function clearResolvedKeywordCache(): void {
  resolvedKeywordCache.clear()
}

/**
 * 弹幕匹配器类
 */
export class DanmakuMatcher {
  private apiClient: DanmakuApiClient

  constructor(apiClient: DanmakuApiClient) {
    this.apiClient = apiClient
  }

  /**
   * 为媒体项匹配弹幕
   * 
   * @param mediaItem - 媒体项
   * @returns 匹配的弹幕结果，如果没有匹配则返回 null
   */
  async matchDanmaku(mediaItem: MediaItem): Promise<DanmakuMatchResult | null> {
    try {
      // 只为视频类型的媒体项匹配弹幕
      if (mediaItem.mediaType !== 'Video') {
        return null
      }

      // 构建搜索关键词
      const searchKeywords = this.buildSearchKeywords(mediaItem)
      
      if (!searchKeywords.anime) {
        console.warn('无法构建搜索关键词:', mediaItem)
        return null
      }

      // 第一步：搜索动画（关键词逐级放宽，命中即止）
      const keywordCandidates = this.buildKeywordCandidates(mediaItem)
      if (keywordCandidates.length === 0) {
        console.warn('无法构建搜索关键词:', mediaItem)
        return null
      }

      const cachedKeyword = resolvedKeywordCache.get(keywordCandidates[0])
      const orderedCandidates = cachedKeyword
        ? [cachedKeyword, ...keywordCandidates.filter((k) => k !== cachedKeyword)]
        : keywordCandidates

      let animeResults: DanmakuAnimeResult[] = []
      let matchedKeyword = ''
      for (const keyword of orderedCandidates) {
        console.log('搜索动画:', keyword)
        animeResults = (await this.apiClient.searchAnime(keyword)) || []
        if (animeResults.length > 0) {
          matchedKeyword = keyword
          // 记住这部剧的有效关键词，后续集数不必重新试错
          resolvedKeywordCache.set(keywordCandidates[0], keyword)
          break
        }
        console.log('该关键词无结果:', keyword)
      }

      if (animeResults.length === 0) {
        console.warn('所有关键词均未匹配到动画:', keywordCandidates)
        return null
      }
      console.log(`命中关键词「${matchedKeyword}」，${animeResults.length} 个候选`)

      void searchKeywords

      // 选择最佳匹配的动画
      const bestAnime = this.selectBestAnimeMatch(animeResults, mediaItem)
      if (!bestAnime) {
        console.log('未找到合适的动画匹配')
        return null
      }

      console.log('找到匹配的动画:', bestAnime)

      // 第二步：获取动画详情（包含剧集列表）
      console.log('获取动画详情:', bestAnime.animeId)
      const bangumiDetail = await this.apiClient.getBangumi(bestAnime.animeId)

      if (!bangumiDetail || !bangumiDetail.episodes || bangumiDetail.episodes.length === 0) {
        console.log('该动画没有剧集信息，使用动画 ID 作为剧集 ID')
        return {
          episodeId: bestAnime.animeId,
          animeTitle: bestAnime.animeTitle,
          episodeTitle: bestAnime.animeTitle,
        }
      }

      console.log(`找到 ${bangumiDetail.episodes.length} 个剧集`)

      // 第三步：如果是剧集，根据集数匹配
      const episodeNumber = this.resolveEpisodeNumber(mediaItem)
      // 注意：这里判断的是「是不是剧集 + 能不能解析出集数」，
      // 不能拿 searchKeywords.episode 当条件 —— 它只在 IndexNumber 存在时才有值，
      // 会导致没有 IndexNumber 的剧集被直接跳过匹配、静默回落到第一集。
      if (mediaItem.type === 'Episode' && episodeNumber !== null) {
        console.log('匹配集数:', episodeNumber)
        const matchedEpisode = this.selectBestEpisodeMatch(
          bangumiDetail.episodes,
          episodeNumber
        )

        if (matchedEpisode) {
          console.log('找到匹配的剧集:', matchedEpisode)
          return {
            episodeId: matchedEpisode.episodeId,
            animeTitle: bestAnime.animeTitle,
            episodeTitle: matchedEpisode.episodeTitle,
          }
        }

        console.warn(
          `未找到第 ${episodeNumber} 集的匹配，回落到第一集` +
            '（若经常出现，请检查片源的集数信息或改用「手动选择弹幕」）'
        )
      }

      // 电影、或确实无法确定集数时，才使用第一集
      const firstEpisode = bangumiDetail.episodes[0]
      return {
        episodeId: firstEpisode.episodeId,
        animeTitle: bestAnime.animeTitle,
        episodeTitle: firstEpisode.episodeTitle,
      }
    } catch (error) {
      console.error('匹配弹幕失败:', error)
      return null
    }
  }

  /**
   * 解析当前媒体项对应的集数。
   *
   * 优先用 Emby 的 IndexNumber；缺失时退回从剧集名称里提取
   * （有些库的 Episode 没有 IndexNumber，但名字里带「第01集」）。
   */
  private resolveEpisodeNumber(mediaItem: MediaItem): number | null {
    if (typeof mediaItem.indexNumber === 'number' && Number.isFinite(mediaItem.indexNumber)) {
      return mediaItem.indexNumber
    }
    return extractEpisodeNumberFromTitle(mediaItem.name)
  }

  /**
   * 生成搜索关键词候选列表（按顺序尝试，命中即止）。
   *
   * 为什么需要级联：媒体库里的剧名常带一堆噪音，例如
   * `夏花(2023) 【国产剧】 from tencent`，而 danmu_api 的搜索是字面匹配 ——
   * 实测多一个字就 0 结果：
   *   `夏花 【国产剧】 from tencent` → 0 条
   *   `夏花 from tencent`            → 0 条
   *   `夏花`                          → 3 条 ✅
   * 所以从「原始」逐级放宽到「只剩标题」。
   */
  private buildKeywordCandidates(mediaItem: MediaItem): string[] {
    const raw = (mediaItem.seriesName || mediaItem.name || '').trim()
    if (!raw) {
      return []
    }

    // 第 1 级：原始名称
    // 第 2 级：去掉各类括号（含中文括号）里的版本/来源/分类标注
    const withoutBrackets = raw
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/（[^）]*）/g, ' ')
      .replace(/【[^】]*】/g, ' ')
      .replace(/〔[^〕]*〕/g, ' ')
      .replace(/「[^」]*」/g, ' ')
      .replace(/《[^》]*》/g, ' ')

    // 第 3 级：再去掉 from 来源、@发布组、画质/编码标签与年份
    const withoutTags = withoutBrackets
      .replace(/\bfrom\b[\s\S]*$/i, ' ')
      .replace(/@[\w.-]+/g, ' ')
      .replace(
        /\b(?:4k|8k|1080p|2160p|720p|480p|web-?dl|webrip|bluray|blu-?ray|bdrip|hdtv|remux|hevc|h\.?264|h\.?265|avc|x264|x265|aac|flac|opus|10bit|8bit|hi10p)\b/gi,
        ' '
      )
      .replace(/\b(?:19|20)\d{2}\b/g, ' ')

    const seen = new Set<string>()
    const candidates: string[] = []
    for (const candidate of [raw, withoutBrackets, withoutTags]) {
      const normalized = candidate.replace(/\s+/g, ' ').trim()
      // 太短的关键词（1 个字符）搜索没有意义，且容易误匹配
      if (normalized.length < 2 || seen.has(normalized)) {
        continue
      }
      seen.add(normalized)
      candidates.push(normalized)
    }

    return candidates
  }

  /**
   * 构建搜索关键词
   * 
   * @param mediaItem - 媒体项
   * @returns 搜索关键词
   */
  private buildSearchKeywords(mediaItem: MediaItem): {
    anime: string
    episode?: string
  } {
    let anime = ''
    let episode: string | undefined

    // 根据媒体类型构建关键词
    if (mediaItem.type === 'Episode') {
      // 剧集：使用剧集名称和集数
      anime = mediaItem.seriesName || mediaItem.name
      
      if (mediaItem.indexNumber !== undefined) {
        episode = `第${mediaItem.indexNumber}集`
      }
    } else if (mediaItem.type === 'Movie') {
      // 电影：使用电影名称
      anime = mediaItem.name
      
      // 如果有年份，添加到搜索关键词
      if (mediaItem.productionYear) {
        anime = `${anime} ${mediaItem.productionYear}`
      }
    } else if (mediaItem.type === 'Series') {
      // 电视剧：使用剧集名称
      anime = mediaItem.name
    } else {
      // 其他类型：使用名称
      anime = mediaItem.name
    }

    // 清理关键词（移除特殊字符，但保留年份用于降级搜索）
    anime = this.cleanKeyword(anime, false)
    if (episode) {
      episode = this.cleanKeyword(episode, false)
    }

    return { anime, episode }
  }

  /**
   * 清理搜索关键词
   * 
   * @param keyword - 原始关键词
   * @param removeYear - 是否移除年份（默认 false）
   * @returns 清理后的关键词
   */
  private cleanKeyword(keyword: string, removeYear: boolean = false): string {
    let cleaned = keyword
      .trim()
      // 移除括号内的内容（通常是版本信息）
      .replace(/\[.*?\]/g, '')
      .replace(/\(.*?\)/g, '')
    
    // 根据参数决定是否移除年份
    if (removeYear) {
      cleaned = cleaned.replace(/\b(19|20)\d{2}\b/g, '')
    }
    
    return cleaned
      // 移除多余的空格
      .replace(/\s+/g, ' ')
      .trim()
  }

  /**
   * 从搜索结果中选择最佳匹配的动画
   * 
   * @param results - 搜索结果列表
   * @param mediaItem - 媒体项
   * @returns 最佳匹配结果
   */
  private selectBestAnimeMatch(
    results: DanmakuAnimeResult[],
    mediaItem: MediaItem
  ): DanmakuAnimeResult | null {
    if (results.length === 0) {
      return null
    }

    // 如果只有一个结果，直接返回
    if (results.length === 1) {
      return results[0]
    }

    // 计算每个结果的匹配分数
    const scored = results.map((result) => ({
      result,
      score: this.calculateAnimeMatchScore(result, mediaItem),
    }))

    // 按分数排序
    scored.sort((a, b) => b.score - a.score)

    // 返回分数最高的结果
    return scored[0].score > 0 ? scored[0].result : null
  }

  /**
   * 从剧集列表中选择最佳匹配的剧集
   * 
   * @param episodes - 剧集列表
   * @param episodeNumber - 集数
   * @returns 最佳匹配的剧集
   */
  private selectBestEpisodeMatch(
    episodes: DanmakuEpisodeResult[],
    episodeNumber: number
  ): DanmakuEpisodeResult | null {
    // 策略 1：从剧集标题里提取集数（各家服务端的标题格式差异很大）
    const byTitle = episodes.find(
      (ep) => extractEpisodeNumberFromTitle(ep.episodeTitle) === episodeNumber
    )
    if (byTitle) {
      console.log(`按标题匹配到第 ${episodeNumber} 集:`, byTitle.episodeTitle)
      return byTitle
    }

    // 策略 2：直接比对服务端给出的 episodeNumber（danmu_api 会返回，值是字符串）。
    // 这是最可靠的一条：不依赖标题格式。
    const byField = episodes.find(
      (ep) => Number.parseInt(String(ep.episodeNumber ?? ''), 10) === episodeNumber
    )
    if (byField) {
      console.log(`按 episodeNumber 字段匹配到第 ${episodeNumber} 集:`, byField.episodeTitle)
      return byField
    }

    // 策略 3：按数组下标兜底。
    // 仅在编号是连续 1..n 时才用（danmu_api 的 episodeNumber 就是下标+1），
    // 否则遇到只收录第 5、10 集的源会整体错位。
    const numbers = episodes.map((ep) => Number.parseInt(String(ep.episodeNumber ?? ''), 10))
    const hasAnyNumber = numbers.some((value) => Number.isFinite(value))
    // 服务端一个编号都没给时，列表本身就是自然顺序（老版 dandanplay 就是这种）；
    // 只要给了编号，就必须是连续 1..n 才敢按下标匹配，避免有跳集的源整体错位
    const isSequential = hasAnyNumber
      ? numbers.every((value, index) => value === index + 1)
      : true
    if (isSequential && episodeNumber > 0 && episodes.length >= episodeNumber) {
      console.log(`按数组下标兜底匹配到第 ${episodeNumber} 集`)
      return episodes[episodeNumber - 1]
    }

    return null
  }

  /**
   * 计算动画匹配分数
   * 
   * @param result - 搜索结果
   * @param mediaItem - 媒体项
   * @returns 匹配分数（越高越好）
   */
  private calculateAnimeMatchScore(
    result: DanmakuAnimeResult,
    mediaItem: MediaItem
  ): number {
    let score = 0

    // 清理标题用于比较（移除年份和特殊字符）
    const itemName = this.cleanKeyword(mediaItem.seriesName || mediaItem.name, true)
    const resultTitle = this.cleanKeyword(result.animeTitle, true)

    // 完全匹配（最高优先级）
    if (itemName === resultTitle) {
      score += 100
    }
    // 包含匹配
    else if (result.animeTitle.includes(itemName) || itemName.includes(resultTitle)) {
      score += 50
    }
    // 部分匹配（计算相似度）
    else {
      const similarity = this.calculateStringSimilarity(itemName, resultTitle)
      score += similarity * 30
    }

    // 年份匹配加分（如果有）
    if (mediaItem.productionYear) {
      const year = mediaItem.productionYear.toString()
      if (result.animeTitle.includes(year)) {
        score += 20
      }
    }

    // 类型匹配加分
    if (mediaItem.type === 'Movie' && result.typeDescription.includes('电影')) {
      score += 10
    } else if (mediaItem.type === 'Episode' && result.typeDescription.includes('动漫')) {
      score += 10
    }

    return score
  }

  /**
   * 计算字符串相似度（简单的 Levenshtein 距离）
   * 
   * @param str1 - 字符串 1
   * @param str2 - 字符串 2
   * @returns 相似度（0-1）
   */
  private calculateStringSimilarity(str1: string, str2: string): number {
    const longer = str1.length > str2.length ? str1 : str2
    const shorter = str1.length > str2.length ? str2 : str1
    
    if (longer.length === 0) {
      return 1.0
    }
    
    const editDistance = this.levenshteinDistance(longer, shorter)
    return (longer.length - editDistance) / longer.length
  }

  /**
   * 计算 Levenshtein 距离
   * 
   * @param str1 - 字符串 1
   * @param str2 - 字符串 2
   * @returns 编辑距离
   */
  private levenshteinDistance(str1: string, str2: string): number {
    const matrix: number[][] = []

    for (let i = 0; i <= str2.length; i++) {
      matrix[i] = [i]
    }

    for (let j = 0; j <= str1.length; j++) {
      matrix[0][j] = j
    }

    for (let i = 1; i <= str2.length; i++) {
      for (let j = 1; j <= str1.length; j++) {
        if (str2.charAt(i - 1) === str1.charAt(j - 1)) {
          matrix[i][j] = matrix[i - 1][j - 1]
        } else {
          matrix[i][j] = Math.min(
            matrix[i - 1][j - 1] + 1, // 替换
            matrix[i][j - 1] + 1,     // 插入
            matrix[i - 1][j] + 1      // 删除
          )
        }
      }
    }

    return matrix[str2.length][str1.length]
  }
}

/**
 * 创建弹幕匹配器实例
 * 
 * @param apiClient - 弹幕 API 客户端
 * @returns 弹幕匹配器实例
 */
export function createDanmakuMatcher(apiClient: DanmakuApiClient): DanmakuMatcher {
  return new DanmakuMatcher(apiClient)
}
